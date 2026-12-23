import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { BANK_ACCOUNT_ID } from './db.js';

// Largest single top-up, payment or request: ₹1,00,000 (in paise).
export const MAX_AMOUNT = 10_000_000;
// Default cap on money a user can send out per day (IST): ₹1,00,000.
export const DEFAULT_DAILY_LIMIT = 10_000_000;
export const PIN_MAX_ATTEMPTS = 5;
export const DEFAULT_PIN_LOCK_MS = 15 * 60 * 1000;

export class ApiError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const now = () => new Date().toISOString();
const IST_OFFSET_MS = 330 * 60 * 1000;

// Start of "today" in India, as a UTC ISO string (daily limits reset at IST midnight).
export function istDayStart(date = new Date()) {
  const ist = new Date(date.getTime() + IST_OFFSET_MS);
  ist.setUTCHours(0, 0, 0, 0);
  return new Date(ist.getTime() - IST_OFFSET_MS).toISOString();
}

// Exact paise -> "1234.50" without floating point.
export function paiseToRupees(paise) {
  const sign = paise < 0 ? '-' : '';
  const abs = Math.abs(paise);
  return `${sign}${Math.trunc(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

// ---------- Validation ----------
function validateAmount(amount) {
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > MAX_AMOUNT) {
    throw new ApiError(400, 'INVALID_AMOUNT',
      `amount must be a whole number of paise between 1 and ${MAX_AMOUNT}`);
  }
}

function validateIdempotencyKey(key) {
  if (typeof key !== 'string' || !/^[A-Za-z0-9_.:-]{8,128}$/.test(key)) {
    throw new ApiError(400, 'IDEMPOTENCY_KEY_REQUIRED',
      'Send an Idempotency-Key header (8-128 chars, e.g. a UUID). Reuse the same key when retrying.');
  }
}

function validateNote(note) {
  if (note === undefined || note === null || note === '') return null;
  if (typeof note !== 'string' || note.length > 140) {
    throw new ApiError(400, 'INVALID_NOTE', 'note must be text of at most 140 characters');
  }
  return note.trim() || null;
}

export function normalizeHandle(handle) {
  if (typeof handle !== 'string') return null;
  const h = handle.trim().replace(/^@/, '').toLowerCase();
  return /^[a-z0-9_]{3,20}$/.test(h) ? h : null;
}

// Real users pick 1234 and 0000. Refuse the PINs a thief tries first.
function validateNewPin(pin) {
  if (typeof pin !== 'string' || !/^\d{4,6}$/.test(pin)) {
    throw new ApiError(400, 'INVALID_PIN', 'PIN must be 4 to 6 digits');
  }
  const digits = [...pin].map(Number);
  const same = digits.every((d) => d === digits[0]);
  const up = digits.every((d, i) => i === 0 || d === digits[i - 1] + 1);
  const down = digits.every((d, i) => i === 0 || d === digits[i - 1] - 1);
  if (same || up || down) {
    throw new ApiError(400, 'WEAK_PIN', 'PIN is too easy to guess. Avoid repeated or sequential digits.');
  }
}

const hashPin = (pin, salt) => scryptSync(pin, salt, 32, { N: 4096, r: 8, p: 1 });

// Text a user typed (names, notes) that starts with = + - @ can run as a formula
// in Excel ("CSV injection"), so it gets a leading apostrophe. Numbers, dates
// and ids we generate ourselves are written as-is so they stay numbers.
function csvCell(value, { userText = false } = {}) {
  let s = value === null || value === undefined ? '' : String(value);
  if (userText && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

export function createWallet(db, {
  dailyLimit = DEFAULT_DAILY_LIMIT,
  pinLockMs = DEFAULT_PIN_LOCK_MS,
} = {}) {
  const q = {
    handleExists: db.prepare('SELECT 1 FROM users WHERE handle = ?'),
    insertUser: db.prepare(
      `INSERT INTO users (id, name, handle, pin_salt, pin_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`),
    insertAccount: db.prepare(
      "INSERT INTO accounts (id, user_id, kind, balance) VALUES (?, ?, 'USER', 0)"),
    insertSession: db.prepare('INSERT INTO sessions (token_hash, user_id, created_at) VALUES (?, ?, ?)'),
    deleteSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
    userBySession: db.prepare(
      `SELECT u.id, u.name, u.handle, a.id AS account_id
         FROM sessions s JOIN users u ON u.id = s.user_id JOIN accounts a ON a.user_id = u.id
        WHERE s.token_hash = ?`),
    userByHandle: db.prepare(
      `SELECT u.id, u.name, u.handle, a.id AS account_id
         FROM users u JOIN accounts a ON a.user_id = u.id WHERE u.handle = ?`),
    userById: db.prepare(
      `SELECT u.id, u.name, u.handle, a.id AS account_id
         FROM users u JOIN accounts a ON a.user_id = u.id WHERE u.id = ?`),
    pinState: db.prepare('SELECT pin_salt, pin_hash, failed_pin_attempts, locked_until FROM users WHERE id = ?'),
    pinFail: db.prepare(
      'UPDATE users SET failed_pin_attempts = failed_pin_attempts + 1 WHERE id = ? RETURNING failed_pin_attempts'),
    pinLock: db.prepare('UPDATE users SET failed_pin_attempts = 0, locked_until = ? WHERE id = ?'),
    pinReset: db.prepare('UPDATE users SET failed_pin_attempts = 0, locked_until = NULL WHERE id = ?'),

    findTxn: db.prepare('SELECT * FROM transactions WHERE user_id = ? AND idempotency_key = ?'),
    txnById: db.prepare('SELECT * FROM transactions WHERE id = ?'),
    // The balance check and the debit are one statement: it only changes the
    // row if the money is there. No read-then-write gap for a race to use.
    debit: db.prepare(
      `UPDATE accounts SET balance = balance - :amount
        WHERE id = :id AND (kind = 'SYSTEM' OR balance >= :amount)
        RETURNING balance`),
    credit: db.prepare(
      'UPDATE accounts SET balance = balance + :amount WHERE id = :id RETURNING balance'),
    insertTxn: db.prepare(
      `INSERT INTO transactions
         (id, user_id, idempotency_key, request_hash, type, from_account, to_account, amount,
          status, failure_code, note, request_id, refund_of, response_status, response_body, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    insertEntry: db.prepare(
      `INSERT INTO ledger_entries (transaction_id, account_id, amount, balance_after, created_at)
       VALUES (?, ?, ?, ?, ?)`),
    balance: db.prepare('SELECT balance FROM accounts WHERE id = ?'),
    spentSince: db.prepare(
      `SELECT COALESCE(SUM(amount), 0) AS spent FROM transactions
        WHERE from_account = ? AND type = 'TRANSFER' AND status = 'COMPLETED' AND created_at >= ?`),
    refundedTotal: db.prepare(
      `SELECT COALESCE(SUM(amount), 0) AS total FROM transactions
        WHERE refund_of = ? AND status = 'COMPLETED'`),
    latestEntryId: db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM ledger_entries WHERE account_id = ?'),
    history: db.prepare(
      `SELECT le.id AS entry_id, le.amount, le.balance_after, le.created_at,
              t.id AS transaction_id, t.type, t.note, t.request_id, t.refund_of, t.amount AS txn_amount,
              cu.name AS counterparty_name, cu.handle AS counterparty_handle,
              (SELECT COALESCE(SUM(r.amount), 0) FROM transactions r
                WHERE r.refund_of = t.id AND r.status = 'COMPLETED') AS refunded
         FROM ledger_entries le
         JOIN transactions t ON t.id = le.transaction_id
         LEFT JOIN accounts ca
                ON ca.id = CASE WHEN le.amount < 0 THEN t.to_account ELSE t.from_account END
         LEFT JOIN users cu ON cu.id = ca.user_id
        WHERE le.account_id = :account
          AND (:before IS NULL OR le.id < :before)
          AND (:after IS NULL OR le.id > :after)
          AND (:direction IS NULL OR (:direction = 'in' AND le.amount > 0) OR (:direction = 'out' AND le.amount < 0))
          AND (:from IS NULL OR le.created_at >= :from)
          AND (:to IS NULL OR le.created_at < :to)
        ORDER BY le.id DESC
        LIMIT :limit`),

    insertRequest: db.prepare(
      `INSERT INTO payment_requests
         (id, requester_id, payer_id, amount, note, status, idempotency_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)`),
    requestByKey: db.prepare('SELECT * FROM payment_requests WHERE requester_id = ? AND idempotency_key = ?'),
    requestById: db.prepare('SELECT * FROM payment_requests WHERE id = ?'),
    markRequestPaid: db.prepare(
      `UPDATE payment_requests SET status = 'PAID', transaction_id = ?, updated_at = ?
        WHERE id = ? AND status = 'PENDING'`),
    closeRequest: db.prepare(
      `UPDATE payment_requests SET status = :status, updated_at = :now
        WHERE id = :id AND status = 'PENDING'
          AND ((:status = 'DECLINED' AND payer_id = :user) OR (:status = 'CANCELLED' AND requester_id = :user))`),
    listRequests: db.prepare(
      `SELECT r.*, ru.name AS requester_name, ru.handle AS requester_handle,
              pu.name AS payer_name, pu.handle AS payer_handle
         FROM payment_requests r
         JOIN users ru ON ru.id = r.requester_id
         JOIN users pu ON pu.id = r.payer_id
        WHERE r.requester_id = :user OR r.payer_id = :user
        ORDER BY (r.status = 'PENDING') DESC, r.updated_at DESC
        LIMIT 50`),
    requestsStamp: db.prepare(
      `SELECT COALESCE(MAX(updated_at), '') AS stamp,
              SUM(payer_id = :user AND status = 'PENDING') AS pending_incoming
         FROM payment_requests WHERE requester_id = :user OR payer_id = :user`),
  };

  // BEGIN IMMEDIATE takes the database write lock up front, so two money
  // movements can never interleave, even across separate server processes.
  function inWriteTransaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw err;
    }
  }

  // A consistent read-only snapshot (WAL gives each read transaction a fixed view).
  function inReadTransaction(fn) {
    db.exec('BEGIN');
    try {
      return fn();
    } finally {
      db.exec('COMMIT');
    }
  }

  const publicUser = (u) => ({ id: u.id, name: u.name, handle: u.handle });

  function newSession(userId) {
    const token = randomBytes(24).toString('base64url');
    q.insertSession.run(sha256(token), userId, now());
    return token;
  }

  // ---------- Accounts & sign-in ----------
  function signup({ name, handle, pin } = {}) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 60) {
      throw new ApiError(400, 'INVALID_NAME', 'Name must be 1-60 characters');
    }
    const h = normalizeHandle(handle);
    if (!h) throw new ApiError(400, 'INVALID_HANDLE', 'Handle must be 3-20 letters, numbers or _');
    validateNewPin(pin);
    const id = `usr_${randomUUID()}`;
    const salt = randomBytes(16).toString('hex');
    const pinHash = hashPin(pin, salt).toString('hex');
    return inWriteTransaction(() => {
      if (q.handleExists.get(h)) throw new ApiError(409, 'HANDLE_TAKEN', `@${h} is already taken`);
      q.insertUser.run(id, name.trim(), h, salt, pinHash, now());
      q.insertAccount.run(`acc_${randomUUID()}`, id);
      return { user: { id, name: name.trim(), handle: h }, token: newSession(id) };
    });
  }

  function login({ handle, pin } = {}) {
    const h = normalizeHandle(handle);
    const user = h && q.userByHandle.get(h);
    if (!user) throw new ApiError(401, 'INVALID_CREDENTIALS', 'Handle or PIN is wrong');
    verifyPin(user.id, pin);
    return inWriteTransaction(() => ({ user: publicUser(user), token: newSession(user.id) }));
  }

  function logout(token) {
    if (token) inWriteTransaction(() => q.deleteSession.run(sha256(token)));
  }

  function authenticate(token) {
    if (!token) return null;
    return q.userBySession.get(sha256(token)) ?? null;
  }

  // Stolen-phone protection: a PIN for every outgoing payment, and a lockout
  // after 5 wrong tries, counted atomically so parallel guesses can't cheat it.
  function verifyPin(userId, pin) {
    if (typeof pin !== 'string' || !/^\d{4,6}$/.test(pin)) {
      throw new ApiError(400, 'PIN_REQUIRED', 'Enter your 4-6 digit PIN');
    }
    const s = q.pinState.get(userId);
    if (s.locked_until && s.locked_until > now()) {
      throw new ApiError(423, 'PIN_LOCKED', 'Too many wrong PINs. Payments are locked for a while.',
        { locked_until: s.locked_until });
    }
    const ok = timingSafeEqual(hashPin(pin, s.pin_salt), Buffer.from(s.pin_hash, 'hex'));
    if (!ok) {
      const result = inWriteTransaction(() => {
        const { failed_pin_attempts: n } = q.pinFail.get(userId);
        if (n >= PIN_MAX_ATTEMPTS) {
          const until = new Date(Date.now() + pinLockMs).toISOString();
          q.pinLock.run(until, userId);
          return { locked_until: until };
        }
        return { attempts_left: PIN_MAX_ATTEMPTS - n };
      });
      if (result.locked_until) {
        throw new ApiError(423, 'PIN_LOCKED', 'Too many wrong PINs. Payments are locked for a while.', result);
      }
      throw new ApiError(403, 'WRONG_PIN',
        `Wrong PIN. ${result.attempts_left} attempt${result.attempts_left === 1 ? '' : 's'} left.`, result);
    }
    if (s.failed_pin_attempts > 0 || s.locked_until) inWriteTransaction(() => q.pinReset.run(userId));
  }

  function resolveHandle(handle) {
    const h = normalizeHandle(handle);
    const user = h && q.userByHandle.get(h);
    if (!user) throw new ApiError(404, 'RECIPIENT_NOT_FOUND', 'No one has that handle');
    return { name: user.name, handle: user.handle };
  }

  function recipientByHandle(sender, handle) {
    const h = normalizeHandle(handle);
    if (!h) throw new ApiError(400, 'INVALID_RECIPIENT', 'Enter a valid handle, like @asha');
    const user = q.userByHandle.get(h);
    if (!user) throw new ApiError(404, 'RECIPIENT_NOT_FOUND', 'No one has that handle');
    if (user.id === sender.id) throw new ApiError(400, 'INVALID_RECIPIENT', 'You cannot pay yourself');
    return user;
  }

  // ---------- The heart of the wallet ----------
  // Moves `amount` from one account to another exactly once per (user,
  // idempotency key), inside one database transaction.
  //   precheck(): runs under the write lock before money moves. Throw an
  //     ApiError to refuse without recording anything, or return
  //     { code, message } for a business failure that is remembered under the key.
  //   onComplete(txnId): extra writes in the same transaction.
  function moveMoney({
    user, idempotencyKey, type, fromAccount, toAccount, amount, note,
    describe = {}, precheck, onComplete, requestId = null, refundOf = null,
  }) {
    const requestHash = sha256(JSON.stringify({ type, toAccount, amount, note, requestId, refundOf }));

    return inWriteTransaction(() => {
      // 1. Seen this key before? Return the stored answer; do not move money again.
      const existing = q.findTxn.get(user.id, idempotencyKey);
      if (existing) {
        if (existing.request_hash !== requestHash) {
          throw new ApiError(409, 'IDEMPOTENCY_KEY_REUSED',
            'This Idempotency-Key was already used for a different request');
        }
        return { status: existing.response_status, body: JSON.parse(existing.response_body), replayed: true };
      }

      const txnId = `txn_${randomUUID()}`;
      const createdAt = now();
      const base = { id: txnId, type, amount, note, created_at: createdAt, request_id: requestId, refund_of: refundOf, ...describe };

      // Remember business failures under this key too, so a retry gets the
      // same answer instead of unexpectedly succeeding minutes later.
      const fail = (code, message, extra = {}) => {
        const body = { error: { code, message, ...extra }, transaction: { ...base, status: 'FAILED' } };
        q.insertTxn.run(txnId, user.id, idempotencyKey, requestHash, type, fromAccount, toAccount, amount,
          'FAILED', code, note, requestId, refundOf, 422, JSON.stringify(body), createdAt);
        return { status: 422, body, replayed: false };
      };

      // 2. Rules that need the lock (daily limit, request still pending, refund cap).
      const refusal = precheck?.();
      if (refusal) return fail(refusal.code, refusal.message, refusal.extra);

      // 3. Debit only if the balance covers it (single conditional UPDATE).
      const debited = q.debit.get({ id: fromAccount, amount });
      if (!debited) return fail('INSUFFICIENT_FUNDS', 'Not enough balance for this payment');

      // 4. Credit the receiver.
      const credited = q.credit.get({ id: toAccount, amount });

      // 5. Record the transaction and both ledger entries (they sum to zero).
      const userBalance = fromAccount === user.account_id ? debited.balance : credited.balance;
      const body = { transaction: { ...base, status: 'COMPLETED' }, balance: userBalance };
      q.insertTxn.run(txnId, user.id, idempotencyKey, requestHash, type, fromAccount, toAccount, amount,
        'COMPLETED', null, note, requestId, refundOf, 201, JSON.stringify(body), createdAt);
      q.insertEntry.run(txnId, fromAccount, -amount, debited.balance, createdAt);
      q.insertEntry.run(txnId, toAccount, amount, credited.balance, createdAt);
      onComplete?.(txnId);

      return { status: 201, body, replayed: false };
    });
  }

  // Fraud / fat-finger protection: cap outgoing payments per IST day.
  // Checked under the write lock, so parallel payments cannot sneak past it.
  const dailyLimitCheck = (user, amount) => () => {
    const { spent } = q.spentSince.get(user.account_id, istDayStart());
    if (spent + amount > dailyLimit) {
      return {
        code: 'DAILY_LIMIT_EXCEEDED',
        message: `This would go over your daily limit of ₹${paiseToRupees(dailyLimit)}`,
        extra: { daily_limit: dailyLimit, spent_today: spent },
      };
    }
    return null;
  };

  // ---------- Money in / money out ----------
  // Add money from the bank. In production this is confirmed by the bank's
  // webhook; here the bank always says yes.
  function topUp(user, { amount, note } = {}, idempotencyKey) {
    validateIdempotencyKey(idempotencyKey);
    validateAmount(amount);
    note = validateNote(note);
    return moveMoney({
      user, idempotencyKey, type: 'TOPUP',
      fromAccount: BANK_ACCOUNT_ID, toAccount: user.account_id, amount, note,
      describe: { counterparty: { name: 'Bank', handle: null } },
    });
  }

  function pay(user, { to_handle, amount, note, pin } = {}, idempotencyKey) {
    validateIdempotencyKey(idempotencyKey);
    validateAmount(amount);
    note = validateNote(note);
    const recipient = recipientByHandle(user, to_handle);
    verifyPin(user.id, pin);
    return moveMoney({
      user, idempotencyKey, type: 'TRANSFER',
      fromAccount: user.account_id, toAccount: recipient.account_id, amount, note,
      describe: { counterparty: { name: recipient.name, handle: recipient.handle } },
      precheck: dailyLimitCheck(user, amount),
    });
  }

  // ---------- Payment requests (split bills, collect money) ----------
  function createRequest(user, { from_handle, amount, note } = {}, idempotencyKey) {
    validateIdempotencyKey(idempotencyKey);
    validateAmount(amount);
    note = validateNote(note);
    const payer = recipientByHandle(user, from_handle);
    return inWriteTransaction(() => {
      const existing = q.requestByKey.get(user.id, idempotencyKey);
      if (existing) {
        if (existing.payer_id !== payer.id || existing.amount !== amount || existing.note !== note) {
          throw new ApiError(409, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used for a different request');
        }
        return { status: 201, body: { request: existing }, replayed: true };
      }
      const id = `req_${randomUUID()}`;
      const t = now();
      q.insertRequest.run(id, user.id, payer.id, amount, note, idempotencyKey, t, t);
      return { status: 201, body: { request: q.requestById.get(id) }, replayed: false };
    });
  }

  function listRequests(user) {
    const rows = q.listRequests.all({ user: user.id });
    const shape = (r, other) => ({
      id: r.id, amount: r.amount, note: r.note, status: r.status,
      transaction_id: r.transaction_id, created_at: r.created_at, updated_at: r.updated_at,
      counterparty: other,
    });
    return {
      incoming: rows.filter((r) => r.payer_id === user.id)
        .map((r) => shape(r, { name: r.requester_name, handle: r.requester_handle })),
      outgoing: rows.filter((r) => r.requester_id === user.id)
        .map((r) => shape(r, { name: r.payer_name, handle: r.payer_handle })),
    };
  }

  function payRequest(user, requestId, { pin } = {}, idempotencyKey) {
    validateIdempotencyKey(idempotencyKey);
    const request = q.requestById.get(requestId);
    if (!request || request.payer_id !== user.id) throw new ApiError(404, 'REQUEST_NOT_FOUND', 'No such request for you');
    const requester = q.userById.get(request.requester_id);
    verifyPin(user.id, pin);
    return moveMoney({
      user, idempotencyKey, type: 'TRANSFER', requestId,
      fromAccount: user.account_id, toAccount: requester.account_id, amount: request.amount, note: request.note,
      describe: { counterparty: { name: requester.name, handle: requester.handle } },
      precheck: () => {
        // Two phones paying the same request at once: only the first one wins.
        const current = q.requestById.get(requestId);
        if (current.status !== 'PENDING') {
          throw new ApiError(409, 'REQUEST_NOT_PENDING', `This request is already ${current.status.toLowerCase()}`);
        }
        return dailyLimitCheck(user, request.amount)();
      },
      onComplete: (txnId) => {
        if (q.markRequestPaid.run(txnId, now(), requestId).changes !== 1) throw new Error('request state changed');
      },
    });
  }

  function closeRequest(user, requestId, status) {
    return inWriteTransaction(() => {
      const { changes } = q.closeRequest.run({ status, now: now(), id: requestId, user: user.id });
      if (changes === 1) return { request: q.requestById.get(requestId) };
      const r = q.requestById.get(requestId);
      const allowed = r && (status === 'DECLINED' ? r.payer_id : r.requester_id) === user.id;
      if (!allowed) throw new ApiError(404, 'REQUEST_NOT_FOUND', 'No such request for you');
      throw new ApiError(409, 'REQUEST_NOT_PENDING', `This request is already ${r.status.toLowerCase()}`);
    });
  }

  // ---------- Refunds (wrong amount, returned goods) ----------
  // Only the person who received a payment can send it back, in full or in
  // parts, never more than they received in total.
  function refund(user, transactionId, { amount, note, pin } = {}, idempotencyKey) {
    validateIdempotencyKey(idempotencyKey);
    validateAmount(amount);
    note = validateNote(note);
    const original = q.txnById.get(transactionId);
    if (!original || original.status !== 'COMPLETED' || original.type !== 'TRANSFER'
        || original.to_account !== user.account_id) {
      throw new ApiError(404, 'PAYMENT_NOT_FOUND', 'No payment to you with that id');
    }
    const payerAccount = original.from_account;
    const payer = db.prepare(
      'SELECT u.name, u.handle FROM accounts a JOIN users u ON u.id = a.user_id WHERE a.id = ?').get(payerAccount);
    verifyPin(user.id, pin);
    return moveMoney({
      user, idempotencyKey, type: 'REFUND', refundOf: transactionId,
      fromAccount: user.account_id, toAccount: payerAccount, amount, note,
      describe: { counterparty: { name: payer.name, handle: payer.handle } },
      precheck: () => {
        const { total } = q.refundedTotal.get(transactionId);
        const remaining = original.amount - total;
        if (amount > remaining) {
          throw new ApiError(422, 'REFUND_EXCEEDS_PAYMENT',
            `You can refund at most ₹${paiseToRupees(remaining)} of this payment`, { refundable: remaining });
        }
        return null;
      },
    });
  }

  // ---------- Reading ----------
  function me(user) {
    return {
      user: publicUser(user),
      currency: 'INR',
      balance: q.balance.get(user.account_id).balance,
      daily_limit: dailyLimit,
      spent_today: q.spentSince.get(user.account_id, istDayStart()).spent,
    };
  }

  function getBalance(user) {
    return { user_id: user.id, currency: 'INR', balance: q.balance.get(user.account_id).balance };
  }

  function shapeEntry(r) {
    const credit = r.amount > 0;
    return {
      entry_id: r.entry_id,
      transaction_id: r.transaction_id,
      type: r.type,
      direction: credit ? 'CREDIT' : 'DEBIT',
      amount: Math.abs(r.amount),
      balance_after: r.balance_after,
      counterparty: r.type === 'TOPUP'
        ? { name: 'Bank', handle: null }
        : { name: r.counterparty_name, handle: r.counterparty_handle },
      note: r.note,
      request_id: r.request_id,
      refund_of: r.refund_of,
      // How much of a received payment can still be sent back.
      refundable: r.type === 'TRANSFER' && credit ? r.txn_amount - r.refunded : 0,
      created_at: r.created_at,
    };
  }

  function getHistory(user, { limit = 20, before = null, direction = null, from = null, to = null } = {}) {
    limit = Math.min(Math.max(Number.parseInt(limit, 10) || 20, 1), 200);
    before = before === null || before === undefined ? null : Number.parseInt(before, 10) || null;
    direction = direction === 'in' || direction === 'out' ? direction : null;
    const rows = q.history.all({ account: user.account_id, before, after: null, direction, from, to, limit });
    const entries = rows.map(shapeEntry);
    return { entries, next_before: rows.length === limit ? rows[rows.length - 1].entry_id : null };
  }

  function statementCsv(user, { from = null, to = null } = {}) {
    const rows = q.history.all({
      account: user.account_id, before: null, after: null, direction: null, from, to, limit: 100_000,
    }).map(shapeEntry).reverse();
    const header = ['Date (UTC)', 'Transaction ID', 'Type', 'Direction', 'Counterparty', 'Handle', 'Note', 'Amount (INR)', 'Balance after (INR)'];
    const lines = rows.map((e) => [
      csvCell(e.created_at), csvCell(e.transaction_id), csvCell(e.type), csvCell(e.direction),
      csvCell(e.counterparty.name, { userText: true }), csvCell(e.counterparty.handle ?? ''),
      csvCell(e.note, { userText: true }),
      csvCell(paiseToRupees(e.direction === 'DEBIT' ? -e.amount : e.amount)), csvCell(paiseToRupees(e.balance_after)),
    ].join(','));
    return [header.map(csvCell).join(','), ...lines].join('\r\n') + '\r\n';
  }

  // For the live feed: what changed for this user since the last look.
  function changesSince(user, lastEntryId, lastStamp) {
    const latest = q.latestEntryId.get(user.account_id).id;
    const { stamp, pending_incoming } = q.requestsStamp.get({ user: user.id });
    if (latest === lastEntryId && stamp === lastStamp) return { changed: false };
    const newEntries = latest > lastEntryId
      ? q.history.all({ account: user.account_id, before: null, after: lastEntryId, direction: null, from: null, to: null, limit: 20 }).map(shapeEntry)
      : [];
    return {
      changed: true,
      last_entry_id: latest,
      requests_stamp: stamp,
      pending_incoming: pending_incoming ?? 0,
      ...me(user),
      new_entries: newEntries,
    };
  }

  function feedCursor(user) {
    return {
      last_entry_id: q.latestEntryId.get(user.account_id).id,
      requests_stamp: q.requestsStamp.get({ user: user.id }).stamp,
    };
  }

  // End-of-day check that every rupee is accounted for.
  function reconcile() {
    return inReadTransaction(() => {
      const all = (sql) => db.prepare(sql).all();
      const ledgerSum = db.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM ledger_entries').get().s;
      const userTotal = db.prepare("SELECT COALESCE(SUM(balance), 0) AS s FROM accounts WHERE kind = 'USER'").get().s;
      const bank = db.prepare('SELECT balance FROM accounts WHERE id = ?').get(BANK_ACCOUNT_ID).balance;

      const problems = {
        balance_mismatches: all(
          `SELECT a.id AS account_id, a.balance, COALESCE(SUM(le.amount), 0) AS ledger_total
             FROM accounts a LEFT JOIN ledger_entries le ON le.account_id = a.id
            GROUP BY a.id HAVING a.balance <> COALESCE(SUM(le.amount), 0)`),
        unbalanced_transactions: all(
          `SELECT transaction_id, SUM(amount) AS total FROM ledger_entries
            GROUP BY transaction_id HAVING SUM(amount) <> 0`),
        completed_without_two_entries: all(
          `SELECT t.id FROM transactions t WHERE t.status = 'COMPLETED'
              AND (SELECT COUNT(*) FROM ledger_entries le WHERE le.transaction_id = t.id) <> 2`).map((r) => r.id),
        failed_with_entries: all(
          `SELECT t.id FROM transactions t WHERE t.status = 'FAILED'
              AND EXISTS (SELECT 1 FROM ledger_entries le WHERE le.transaction_id = t.id)`).map((r) => r.id),
        negative_user_balances: all("SELECT id, balance FROM accounts WHERE kind = 'USER' AND balance < 0"),
        over_refunded_payments: all(
          `SELECT o.id, o.amount, SUM(r.amount) AS refunded FROM transactions o
             JOIN transactions r ON r.refund_of = o.id AND r.status = 'COMPLETED'
            GROUP BY o.id HAVING SUM(r.amount) > o.amount`),
        paid_requests_without_payment: all(
          `SELECT pr.id FROM payment_requests pr
             LEFT JOIN transactions t ON t.id = pr.transaction_id AND t.status = 'COMPLETED'
            WHERE pr.status = 'PAID' AND t.id IS NULL`).map((r) => r.id),
      };
      const counts = db.prepare(
        `SELECT COUNT(*) AS transactions, SUM(status = 'COMPLETED') AS completed, SUM(status = 'FAILED') AS failed
           FROM transactions`).get();

      const ok = ledgerSum === 0 && userTotal + bank === 0
        && Object.values(problems).every((list) => list.length === 0);

      return {
        ok,
        checked_at: now(),
        totals: {
          ledger_sum: ledgerSum,
          money_in_user_wallets: userTotal,
          money_received_from_banks: -bank,
          transactions: counts.transactions,
          completed: counts.completed ?? 0,
          failed: counts.failed ?? 0,
        },
        problems,
      };
    });
  }

  return {
    signup, login, logout, authenticate, resolveHandle,
    topUp, pay, createRequest, listRequests, payRequest,
    declineRequest: (user, id) => closeRequest(user, id, 'DECLINED'),
    cancelRequest: (user, id) => closeRequest(user, id, 'CANCELLED'),
    refund, me, getBalance, getHistory, statementCsv, changesSince, feedCursor, reconcile,
  };
}
