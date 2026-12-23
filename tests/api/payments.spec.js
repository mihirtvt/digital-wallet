// The four rules from the problem statement, proven under real concurrency
// (the server runs 4 worker processes sharing one database).
import { test, expect, call, key, createUser, balanceOf, reconcile, pay } from '../support/helpers.js';

test('a payment sent 20 times at the same moment is carried out once', async ({ request }) => {
  const alice = await createUser(request, { name: 'Alice', balance: 100_00 });
  const bob = await createUser(request, { name: 'Bob' });
  const idem = key();

  const results = await Promise.all(Array.from({ length: 20 }, () => pay(request, alice, bob, 10_00, { idem })));

  expect(results.every((r) => r.status === 201)).toBe(true);
  expect(new Set(results.map((r) => r.body.transaction.id)).size).toBe(1);
  expect(results.filter((r) => r.headers['idempotent-replayed'] === 'true')).toHaveLength(19);
  expect(await balanceOf(request, alice)).toBe(90_00);
  expect(await balanceOf(request, bob)).toBe(10_00);
});

test('a top-up retried 10 times adds money once', async ({ request }) => {
  const alice = await createUser(request, { name: 'Alice' });
  const idem = key();
  const results = await Promise.all(Array.from({ length: 10 }, () =>
    call(request, 'POST', '/wallet/topup', { token: alice.token, idem, body: { amount: 500_00 } })));
  expect(results.every((r) => r.status === 201)).toBe(true);
  expect(await balanceOf(request, alice)).toBe(500_00);
});

test('reusing a key for a different payment is refused and moves nothing', async ({ request }) => {
  const alice = await createUser(request, { balance: 100_00 });
  const bob = await createUser(request);
  const idem = key();
  expect((await pay(request, alice, bob, 10_00, { idem })).status).toBe(201);
  const second = await pay(request, alice, bob, 20_00, { idem });
  expect(second.status).toBe(409);
  expect(second.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  expect(await balanceOf(request, alice)).toBe(90_00);
});

test('50 payments at once from a ₹100 wallet: exactly 10 of ₹10 succeed, never below zero', async ({ request }) => {
  const alice = await createUser(request, { balance: 100_00 });
  const shops = await Promise.all(Array.from({ length: 5 }, (_, i) => createUser(request, { name: `Shop ${i}` })));

  const results = await Promise.all(Array.from({ length: 50 }, (_, i) => pay(request, alice, shops[i % 5], 10_00)));

  expect(results.filter((r) => r.status === 201)).toHaveLength(10);
  const failed = results.filter((r) => r.status === 422);
  expect(failed).toHaveLength(40);
  expect(failed.every((r) => r.body.error.code === 'INSUFFICIENT_FUNDS')).toBe(true);
  expect(await balanceOf(request, alice)).toBe(0);
  const received = (await Promise.all(shops.map((s) => balanceOf(request, s)))).reduce((a, b) => a + b, 0);
  expect(received).toBe(100_00);
});

test('A pays B while B pays A at the same moment: no deadlock, balances right', async ({ request }) => {
  const a = await createUser(request, { balance: 500_00 });
  const b = await createUser(request, { balance: 500_00 });
  const results = await Promise.all(Array.from({ length: 100 }, (_, i) =>
    (i % 2 ? pay(request, a, b, 1_00) : pay(request, b, a, 1_00))));
  expect(results.every((r) => r.status === 201)).toBe(true);
  expect(await balanceOf(request, a)).toBe(500_00);
  expect(await balanceOf(request, b)).toBe(500_00);
});

test('300 random payments at once between 10 users keep total money and the books balanced', async ({ request }) => {
  const users = await Promise.all(Array.from({ length: 10 }, (_, i) => createUser(request, { name: `User ${i}`, balance: 1_000_00 })));
  const total = async () => (await Promise.all(users.map((u) => balanceOf(request, u)))).reduce((a, b) => a + b, 0);
  const before = await total();

  const results = await Promise.all(Array.from({ length: 300 }, () => {
    const from = users[Math.floor(Math.random() * 10)];
    let to = users[Math.floor(Math.random() * 10)];
    if (to === from) to = users[(users.indexOf(from) + 1) % 10];
    return pay(request, from, to, 1 + Math.floor(Math.random() * 400_00));
  }));

  expect(results.every((r) => r.status === 201 || r.status === 422)).toBe(true);
  const balances = await Promise.all(users.map((u) => balanceOf(request, u)));
  expect(balances.every((b) => b >= 0)).toBe(true);
  expect(await total()).toBe(before);

  const report = await reconcile(request);
  expect(report.ok, JSON.stringify(report.problems)).toBe(true);
  expect(report.totals.ledger_sum).toBe(0);
  expect(report.totals.money_in_user_wallets).toBe(report.totals.money_received_from_banks);
});

test('a failed payment is remembered: retrying its key returns the same failure', async ({ request }) => {
  const alice = await createUser(request, { balance: 5_00 });
  const bob = await createUser(request);
  const idem = key();
  expect((await pay(request, alice, bob, 10_00, { idem })).status).toBe(422);
  await call(request, 'POST', '/wallet/topup', { token: alice.token, idem: key(), body: { amount: 100_00 } });
  const retry = await pay(request, alice, bob, 10_00, { idem });
  expect(retry.status).toBe(422);
  expect(retry.headers['idempotent-replayed']).toBe('true');
  expect(await balanceOf(request, alice)).toBe(105_00);
});

test('bad input is rejected and moves no money', async ({ request }) => {
  const alice = await createUser(request, { balance: 100_00 });
  const bob = await createUser(request);
  for (const amount of [0, -100, 10.5, '100', null, 10_000_001]) {
    const r = await call(request, 'POST', '/wallet/pay', { token: alice.token, idem: key(), body: { to_handle: bob.handle, amount, pin: alice.pin } });
    expect(r.status, `amount ${amount}`).toBe(400);
    expect(r.body.error.code).toBe('INVALID_AMOUNT');
  }
  const send = (body, opts = {}) => call(request, 'POST', '/wallet/pay', { token: alice.token, idem: key(), body: { amount: 100, pin: alice.pin, ...body }, ...opts });
  expect((await send({ to_handle: alice.handle })).status).toBe(400);
  expect((await send({ to_handle: 'nobody_here_123' })).status).toBe(404);
  expect((await send({ to_handle: bob.handle }, { idem: undefined })).status).toBe(400);
  expect((await send({ to_handle: bob.handle, pin: undefined })).body.error.code).toBe('PIN_REQUIRED');
  expect((await call(request, 'POST', '/wallet/pay', { idem: key(), body: { to_handle: bob.handle, amount: 100 } })).status).toBe(401);
  expect((await call(request, 'GET', '/admin/reconcile')).status).toBe(401);
  expect(await balanceOf(request, alice)).toBe(100_00);
});

test('history lists every movement with the running balance and counterparty', async ({ request }) => {
  const alice = await createUser(request, { name: 'Alice', balance: 100_00 });
  const bob = await createUser(request, { name: 'Bob' });
  await pay(request, alice, bob, 30_00, { note: 'lunch' });

  const { body } = await call(request, 'GET', '/wallet/history', { token: alice.token });
  const [sent, topup] = body.entries;
  expect(sent).toMatchObject({ type: 'TRANSFER', direction: 'DEBIT', amount: 30_00, balance_after: 70_00, note: 'lunch', counterparty: { name: 'Bob', handle: bob.handle } });
  expect(topup).toMatchObject({ type: 'TOPUP', counterparty: { name: 'Bank' } });

  const inbox = (await call(request, 'GET', '/wallet/history?direction=in', { token: bob.token })).body.entries;
  expect(inbox[0]).toMatchObject({ direction: 'CREDIT', refundable: 30_00, counterparty: { name: 'Alice' } });
  const outbox = (await call(request, 'GET', '/wallet/history?direction=out', { token: bob.token })).body.entries;
  expect(outbox).toHaveLength(0);
});
