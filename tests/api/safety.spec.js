// Real-world problems: stolen phones, fraud limits, refunds, requests, statements.
import { openDb } from '../../src/db.js';
import { DB_FILE, BASE_URL } from '../support/env.js';
import { test, expect, call, key, createUser, balanceOf, reconcile, pay, uniqueHandle } from '../support/helpers.js';

test.describe('accounts and PIN', () => {
  test('weak PINs, bad handles and taken handles are refused at sign-up', async ({ request }) => {
    for (const pin of ['1234', '0000', '9876', '12', 'abcd']) {
      const r = await call(request, 'POST', '/auth/signup', { body: { name: 'X', handle: uniqueHandle(), pin } });
      expect(r.status, pin).toBe(400);
    }
    expect((await call(request, 'POST', '/auth/signup', { body: { name: 'X', handle: 'no', pin: '2580' } })).body.error.code).toBe('INVALID_HANDLE');
    const taken = await createUser(request);
    const dup = await call(request, 'POST', '/auth/signup', { body: { name: 'Y', handle: taken.handle.toUpperCase(), pin: '2580' } });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('HANDLE_TAKEN');
  });

  test('log in with handle + PIN, log out ends the session', async ({ request }) => {
    const u = await createUser(request);
    const login = await call(request, 'POST', '/auth/login', { body: { handle: `@${u.handle.toUpperCase()}`, pin: u.pin } });
    expect(login.status).toBe(200);
    const token = login.body.token;
    expect((await call(request, 'GET', '/me', { token })).status).toBe(200);
    await call(request, 'POST', '/auth/logout', { token });
    expect((await call(request, 'GET', '/me', { token })).status).toBe(401);
    expect((await call(request, 'GET', '/me', { token: u.token })).status).toBe(200); // other device unaffected
  });

  test('5 wrong PINs lock payments, even when guessed in parallel; no money moves', async ({ request }) => {
    const thief = await createUser(request, { balance: 1_000_00 });
    const fence = await createUser(request);

    const first = await pay(request, thief, fence, 100_00, { pin: '1397' });
    expect(first.status).toBe(403);
    expect(first.body.error).toMatchObject({ code: 'WRONG_PIN', attempts_left: 4 });

    const guesses = await Promise.all(['1111', '2222', '3333', '4444', '5555', '6666'].map((pin) =>
      pay(request, thief, fence, 100_00, { pin: pin.replace(/^(.)(.)/, '$2$1') })));
    expect(guesses.some((r) => r.status === 423)).toBe(true);

    const withRightPin = await pay(request, thief, fence, 100_00);
    expect(withRightPin.status).toBe(423);
    expect(withRightPin.body.error.code).toBe('PIN_LOCKED');
    expect(withRightPin.body.error.locked_until).toBeTruthy();
    const loginLocked = await call(request, 'POST', '/auth/login', { body: { handle: thief.handle, pin: thief.pin } });
    expect(loginLocked.status).toBe(423);

    expect(await balanceOf(request, thief)).toBe(1_000_00);
    expect(await balanceOf(request, fence)).toBe(0);
  });

  test('a correct PIN resets the wrong-PIN counter', async ({ request }) => {
    const u = await createUser(request, { balance: 10_00 });
    const v = await createUser(request);
    for (let i = 0; i < 3; i++) await pay(request, u, v, 1_00, { pin: '1397' });
    expect((await pay(request, u, v, 1_00)).status).toBe(201);
    const next = await pay(request, u, v, 1_00, { pin: '1397' });
    expect(next.body.error.attempts_left).toBe(4);
  });

  test('handles resolve to a name before paying (wrong-recipient protection)', async ({ request }) => {
    const asha = await createUser(request, { name: 'Asha Verma' });
    const me = await createUser(request);
    const r = await call(request, 'GET', `/users/resolve?handle=@${asha.handle}`, { token: me.token });
    expect(r.body.user).toEqual({ name: 'Asha Verma', handle: asha.handle });
    expect((await call(request, 'GET', '/users/resolve?handle=ghost_user_x', { token: me.token })).status).toBe(404);
    expect((await call(request, 'GET', `/users/resolve?handle=${asha.handle}`)).status).toBe(401);
  });
});

test.describe('daily limit', () => {
  test('5 payments of ₹30,000 at once under a ₹1,00,000 daily limit: exactly 3 go through', async ({ request }) => {
    const rich = await createUser(request, { balance: 2_00_000_00 });
    const shop = await createUser(request);
    const results = await Promise.all(Array.from({ length: 5 }, () => pay(request, rich, shop, 30_000_00)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(3);
    const refused = results.filter((r) => r.status === 422);
    expect(refused).toHaveLength(2);
    expect(refused.every((r) => r.body.error.code === 'DAILY_LIMIT_EXCEEDED')).toBe(true);

    const me = (await call(request, 'GET', '/me', { token: rich.token })).body;
    expect(me).toMatchObject({ spent_today: 90_000_00, daily_limit: 1_00_000_00, balance: 1_10_000_00 });
  });
});

test.describe('payment requests', () => {
  test('a request paid from 5 devices at once is paid exactly once', async ({ request }) => {
    const asha = await createUser(request, { name: 'Asha' });
    const rahul = await createUser(request, { name: 'Rahul', balance: 1_000_00 });
    const created = await call(request, 'POST', '/requests', { token: asha.token, idem: key(), body: { from_handle: rahul.handle, amount: 350_00, note: 'Cab' } });
    expect(created.status).toBe(201);
    const id = created.body.request.id;

    const tries = await Promise.all(Array.from({ length: 5 }, () =>
      call(request, 'POST', `/requests/${id}/pay`, { token: rahul.token, idem: key(), body: { pin: rahul.pin } })));
    expect(tries.filter((r) => r.status === 201)).toHaveLength(1);
    expect(tries.filter((r) => r.status === 409).every((r) => r.body.error.code === 'REQUEST_NOT_PENDING')).toBe(true);

    expect(await balanceOf(request, asha)).toBe(350_00);
    expect(await balanceOf(request, rahul)).toBe(650_00);
    const list = (await call(request, 'GET', '/requests', { token: asha.token })).body;
    expect(list.outgoing[0]).toMatchObject({ status: 'PAID', counterparty: { name: 'Rahul' } });
    expect((await call(request, 'POST', `/requests/${id}/decline`, { token: rahul.token })).status).toBe(409);
  });

  test('requester cannot pay their own request; decline and cancel follow who owns it', async ({ request }) => {
    const asha = await createUser(request);
    const rahul = await createUser(request, { balance: 100_00 });
    const mk = async () => (await call(request, 'POST', '/requests', { token: asha.token, idem: key(), body: { from_handle: rahul.handle, amount: 10_00 } })).body.request.id;

    const r1 = await mk();
    expect((await call(request, 'POST', `/requests/${r1}/pay`, { token: asha.token, idem: key(), body: { pin: asha.pin } })).status).toBe(404);
    expect((await call(request, 'POST', `/requests/${r1}/cancel`, { token: rahul.token })).status).toBe(404);
    expect((await call(request, 'POST', `/requests/${r1}/decline`, { token: rahul.token })).body.request.status).toBe('DECLINED');

    const r2 = await mk();
    expect((await call(request, 'POST', `/requests/${r2}/cancel`, { token: asha.token })).body.request.status).toBe('CANCELLED');
    expect((await call(request, 'POST', `/requests/${r2}/pay`, { token: rahul.token, idem: key(), body: { pin: rahul.pin } })).status).toBe(409);
    expect(await balanceOf(request, rahul)).toBe(100_00);
  });

  test('creating a request twice with one key makes one request', async ({ request }) => {
    const asha = await createUser(request);
    const rahul = await createUser(request);
    const idem = key();
    const body = { from_handle: rahul.handle, amount: 50_00 };
    const [a, b] = await Promise.all([1, 2].map(() => call(request, 'POST', '/requests', { token: asha.token, idem, body })));
    expect(a.body.request.id).toBe(b.body.request.id);
    expect((await call(request, 'GET', '/requests', { token: rahul.token })).body.incoming).toHaveLength(1);
  });
});

test.describe('refunds', () => {
  test('partial refunds never exceed the original payment, even in parallel', async ({ request }) => {
    const buyer = await createUser(request, { name: 'Buyer', balance: 1_000_00 });
    const shop = await createUser(request, { name: 'Shop' });
    const paid = await pay(request, buyer, shop, 1_000_00);
    const txn = paid.body.transaction.id;
    const refund = (amount, idem = key(), who = shop) =>
      call(request, 'POST', `/transactions/${txn}/refund`, { token: who.token, idem, body: { amount, pin: who.pin } });

    expect((await refund(400_00)).status).toBe(201);
    const tooMuch = await refund(700_00);
    expect(tooMuch.status).toBe(422);
    expect(tooMuch.body.error).toMatchObject({ code: 'REFUND_EXCEEDS_PAYMENT', refundable: 600_00 });

    const parallel = await Promise.all([1, 2, 3].map(() => refund(250_00)));
    expect(parallel.filter((r) => r.status === 201)).toHaveLength(2);

    expect(await balanceOf(request, buyer)).toBe(900_00);
    expect(await balanceOf(request, shop)).toBe(100_00);
    expect((await refund(100_00, key(), buyer)).status).toBe(404); // payer cannot "refund" themselves

    const shopHistory = (await call(request, 'GET', '/wallet/history?direction=in', { token: shop.token })).body.entries;
    expect(shopHistory[0].refundable).toBe(100_00);
    expect((await reconcile(request)).ok).toBe(true);
  });
});

test.describe('statement, ledger, live feed, headers', () => {
  test('CSV statement has every entry and neutralises spreadsheet formulas', async ({ request }) => {
    const a = await createUser(request, { name: 'Alice', balance: 100_00 });
    const b = await createUser(request, { name: '=cmd|calc' });
    await pay(request, a, b, 12_50, { note: '=HYPERLINK("http://evil","click")' });
    const r = await call(request, 'GET', '/wallet/statement.csv', { token: a.token });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toContain('text/csv');
    expect(r.headers['content-disposition']).toContain(`statement-${a.handle}.csv`);
    const lines = r.body.replace(/^\uFEFF/, '').trim().split('\r\n');
    expect(lines[0]).toContain('"Amount (INR)"');
    expect(lines).toHaveLength(3);
    expect(lines[2]).toContain(`"'=HYPERLINK(""http://evil"",""click"")"`);
    expect(lines[2]).toContain(`"'=cmd|calc"`);
    expect(lines[2]).toContain('"-12.50"');
    expect(lines[1]).toContain('"100.00"');
  });

  test('the ledger cannot be edited or deleted, even directly in the database', async () => {
    const db = openDb(DB_FILE);
    try {
      expect(() => db.exec('UPDATE ledger_entries SET amount = amount + 1')).toThrow(/append-only/);
      expect(() => db.exec('DELETE FROM ledger_entries')).toThrow(/append-only/);
      expect(() => db.exec("UPDATE accounts SET balance = -1 WHERE kind = 'USER'")).toThrow(/CHECK constraint/);
    } finally {
      db.close();
    }
  });

  test('the live feed pushes a payment to the receiver within seconds', async ({ request }) => {
    const alice = await createUser(request, { name: 'Alice', balance: 100_00 });
    const bob = await createUser(request, { name: 'Bob' });
    const controller = new AbortController();
    const res = await fetch(`${BASE_URL}/wallet/events`, { headers: { Authorization: `Bearer ${bob.token}` }, signal: controller.signal });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let text = '';
    const waitFor = async (pattern) => {
      const deadline = Date.now() + 8000;
      while (!pattern.test(text)) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${pattern}: ${text}`);
        text += (await reader.read()).value ?? '';
      }
    };
    await waitFor(/event: ready/);
    await pay(request, alice, bob, 42_00);
    await waitFor(/event: update\ndata: .*"balance":4200/);
    expect(text).toContain('"name":"Alice"');
    controller.abort();
  });

  test('security headers are set and only known files are served', async ({ request }) => {
    const page = await request.get('/');
    expect(page.headers()['content-security-policy']).toContain("script-src 'self'");
    expect(page.headers()['x-frame-options']).toBe('DENY');
    expect(page.headers()['x-content-type-options']).toBe('nosniff');
    expect((await request.get('/../src/db.js')).status()).toBe(404);
    expect((await request.get('/wallet.db')).status()).toBe(404);
  });
});
