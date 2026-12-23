import { test, expect, createUser, balanceOf, balanceText, dialog, goTab, PIN } from '../support/helpers.js';

const openSend = (page) => page.getByRole('button', { name: 'Send', exact: true }).click();

async function fillSendDetails(page, { handle, amount, note }) {
  const d = dialog(page, 'Send money');
  await d.getByLabel('To', { exact: true }).fill(handle);
  await d.getByLabel('Amount').fill(amount);
  if (note) await d.getByLabel('Note (optional)').fill(note);
  return d;
}

test('add money with a quick-amount chip', async ({ request, signedIn }) => {
  const user = await createUser(request);
  const page = await signedIn(user);

  await page.getByRole('button', { name: 'Add money' }).click();
  const d = dialog(page, 'Add money');
  await d.getByRole('button', { name: '₹1,000' }).click();
  await expect(d.getByLabel('Amount')).toHaveValue('1000');
  await d.getByRole('button', { name: 'Add money' }).click();

  await expect(d).toBeHidden();
  await expect(page.locator('.toast').filter({ hasText: 'Added ₹1,000.00 to your wallet' })).toBeVisible();
  await expect(balanceText(page)).toHaveText('₹1,000.00');
  await expect(page.locator('#recent li').first()).toContainText('Bank top-up');
  await expect(page.locator('#recent li').first()).toContainText('+₹1,000');
  expect(await balanceOf(request, user)).toBe(1_000_00);
});

test('send money: recipient name shown first, wrong PIN handled, paid exactly once', async ({ request, signedIn }) => {
  const me = await createUser(request, { name: 'Asha Verma', balance: 1_000_00 });
  const rahul = await createUser(request, { name: 'Rahul Mehta' });
  const page = await signedIn(me);

  await openSend(page);
  const d = await fillSendDetails(page, { handle: rahul.handle, amount: '250', note: 'Chai' });
  await expect(d.locator('#send-to-status')).toHaveText('Rahul Mehta');
  await d.getByRole('button', { name: 'Review payment' }).click();

  const review = dialog(page, 'Review payment');
  await expect(review.locator('[data-review-amount]')).toHaveText('₹250.00');
  await expect(review.locator('[data-review-name]')).toHaveText('Rahul Mehta');
  await expect(review.locator('[data-review-note]')).toHaveText('“Chai”');
  await expect(review.getByLabel('Enter PIN to pay')).toBeFocused();

  await review.getByLabel('Enter PIN to pay').fill('1397');
  await review.getByRole('button', { name: 'Pay ₹250.00' }).click();
  await expect(review.locator('#send-step-confirm [data-error]')).toHaveText('Wrong PIN. 4 attempts left.');
  expect(await balanceOf(request, me)).toBe(1_000_00);

  await review.getByLabel('Enter PIN to pay').fill(PIN);
  await review.getByRole('button', { name: 'Pay ₹250.00' }).click();
  const done = dialog(page, 'Payment sent');
  await expect(done.getByText('Paid ₹250.00 to Rahul Mehta')).toBeVisible();
  await done.getByRole('button', { name: 'Done' }).click();

  await expect(balanceText(page)).toHaveText('₹750.00');
  await expect(page.locator('#recent li').first()).toContainText('Rahul Mehta');
  await expect(page.locator('#recent li').first()).toContainText('−₹250');
  await goTab(page, 'History');
  await expect(page.locator('#history li').first()).toContainText('Paid · Chai');
  await goTab(page, 'Profile');
  await expect(page.locator('#limit-text')).toHaveText('₹250 of ₹1,00,000');
  expect(await balanceOf(request, rahul)).toBe(250_00);
});

test('checks before the PIN step: unknown handle, paying yourself, more than the balance', async ({ request, signedIn }) => {
  const me = await createUser(request, { balance: 100_00 });
  const other = await createUser(request, { name: 'Neha' });
  const page = await signedIn(me);
  await openSend(page);
  const d = dialog(page, 'Send money');

  await d.getByLabel('To', { exact: true }).fill('nobody_has_this');
  await expect(d.locator('#send-to-status')).toHaveText('No one has that handle.');

  await d.getByLabel('To', { exact: true }).fill(me.handle);
  await expect(d.locator('#send-to-status')).toHaveText("That's you. Pick someone else.");

  await fillSendDetails(page, { handle: other.handle, amount: '150' });
  await expect(d.locator('#send-to-status')).toHaveText('Neha');
  await d.getByRole('button', { name: 'Review payment' }).click();
  await expect(d.locator('#send-step-details [data-error]')).toHaveText('You have ₹100.00. Add money or send less.');
  await expect(d.getByLabel('Amount')).toHaveAttribute('aria-invalid', 'true');

  await d.getByLabel('Amount').fill('abc');
  await d.getByRole('button', { name: 'Review payment' }).click();
  await expect(d.locator('#send-step-details [data-error]')).toHaveText('Enter an amount, like 250 or 99.50');
});

test('double-clicking Pay sends one payment', async ({ request, signedIn }) => {
  const me = await createUser(request, { balance: 500_00 });
  const to = await createUser(request, { name: 'Shop' });
  const page = await signedIn(me);
  await openSend(page);
  await fillSendDetails(page, { handle: to.handle, amount: '100' });
  await expect(page.locator('#send-to-status')).toHaveText('Shop');
  await dialog(page, 'Send money').getByRole('button', { name: 'Review payment' }).click();
  const review = dialog(page, 'Review payment');
  await review.getByLabel('Enter PIN to pay').fill(PIN);
  await review.getByRole('button', { name: 'Pay ₹100.00' }).dblclick();
  await expect(dialog(page, 'Payment sent')).toBeVisible();
  await expect(balanceText(page)).toHaveText('₹400.00');
  expect(await balanceOf(request, to)).toBe(100_00);
});

test('connection drops after the server took the payment: the app retries with the same key and charges once', async ({ request, signedIn }) => {
  const me = await createUser(request, { balance: 1_000_00 });
  const to = await createUser(request, { name: 'Kiran' });
  const page = await signedIn(me);

  // Let the first request reach the server, then cut the connection before
  // the phone hears back: the classic "did my payment go through?" moment.
  const keys = [];
  await page.route('**/wallet/pay', async (route) => {
    keys.push(route.request().headers()['idempotency-key']);
    if (keys.length === 1) {
      await route.fetch();
      return route.abort('connectionreset');
    }
    return route.continue();
  });

  await openSend(page);
  await fillSendDetails(page, { handle: to.handle, amount: '300' });
  await expect(page.locator('#send-to-status')).toHaveText('Kiran');
  await dialog(page, 'Send money').getByRole('button', { name: 'Review payment' }).click();
  const review = dialog(page, 'Review payment');
  await review.getByLabel('Enter PIN to pay').fill(PIN);
  await review.getByRole('button', { name: 'Pay ₹300.00' }).click();

  await expect(page.locator('.toast').filter({ hasText: 'Connection dropped. Retrying safely' })).toBeVisible();
  await expect(dialog(page, 'Payment sent').getByText('Paid ₹300.00 to Kiran')).toBeVisible();
  expect(keys.length).toBeGreaterThanOrEqual(2);
  expect(new Set(keys).size).toBe(1);
  expect(await balanceOf(request, me)).toBe(700_00);
  expect(await balanceOf(request, to)).toBe(300_00);
});

test('activity filters and the CSV statement download', async ({ request, signedIn }) => {
  const me = await createUser(request, { name: 'Zoya', balance: 900_00 });
  const friend = await createUser(request, { name: 'Dev', balance: 50_00 });
  await request.fetch('/wallet/pay', {
    method: 'POST', headers: { Authorization: `Bearer ${friend.token}`, 'Idempotency-Key': crypto.randomUUID() },
    data: { to_handle: me.handle, amount: 50_00, pin: PIN, note: 'Snacks' },
  });
  const page = await signedIn(me);
  await page.getByRole('link', { name: 'See all' }).click();
  await expect(page.locator('#view-history')).toBeVisible();
  await expect(page.locator('#history li')).toHaveCount(2);

  await page.getByRole('button', { name: 'Money out' }).click();
  await expect(page.getByText('No payments sent yet.')).toBeVisible();
  await page.getByRole('button', { name: 'Money in' }).click();
  await expect(page.locator('#history li')).toHaveCount(2);
  await expect(page.locator('#history li').first()).toContainText('Dev');
  await expect(page.locator('#history li').first()).toContainText('Received · Snacks');

  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Statement (CSV)' }).click()]);
  expect(download.suggestedFilename()).toBe(`statement-${me.handle}.csv`);
  const csv = await (await download.createReadStream()).toArray().then((c) => Buffer.concat(c).toString('utf8'));
  expect(csv).toContain('"Amount (INR)"');
  expect(csv).toContain('"Dev"');
  expect(csv).toContain('"Snacks"');
  expect(csv).toContain('"900.00"');
});
