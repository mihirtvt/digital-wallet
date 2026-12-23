// Two people, two browsers, one wallet service: updates arrive without reloading.
import { test, expect, createUser, pay, balanceText, balanceOf, dialog, goTab, openRequests, PIN } from '../support/helpers.js';

test('money sent to me appears live: toast, balance and activity, no reload', async ({ request, signedIn }) => {
  const asha = await createUser(request, { name: 'Asha' });
  const rahul = await createUser(request, { name: 'Rahul Mehta', balance: 1_000_00 });
  const page = await signedIn(asha);
  await page.evaluate(() => { window.__sameDocument = true; });

  await pay(request, rahul, asha, 500_00, { note: 'Movie' });

  await expect(page.locator('.toast').filter({ hasText: 'Received ₹500.00 from Rahul Mehta' })).toBeVisible();
  await expect(balanceText(page)).toHaveText('₹500.00');
  await expect(page.locator('#recent li').first()).toContainText('Rahul Mehta');
  await expect(page.locator('#recent li').first()).toContainText('+₹500');
  await goTab(page, 'History');
  await expect(page.locator('#history li').first()).toContainText('Received · Movie');
  expect(await page.evaluate(() => window.__sameDocument)).toBe(true);
});

test('request money: the friend sees it live, pays with PIN, both sides update', async ({ request, signedIn }) => {
  const asha = await createUser(request, { name: 'Asha Verma' });
  const rahul = await createUser(request, { name: 'Rahul Mehta', balance: 1_000_00 });
  const ashaPage = await signedIn(asha);
  const rahulPage = await signedIn(rahul);

  // Asha asks Rahul for ₹350.
  await ashaPage.getByRole('button', { name: 'Request', exact: true }).click();
  const req = dialog(ashaPage, 'Request money');
  await req.getByLabel('From').fill(rahul.handle);
  await expect(req.locator('#request-from-status')).toHaveText('Rahul Mehta');
  await req.getByLabel('Amount').fill('350');
  await req.getByLabel("What's it for? (optional)").fill('Cab to airport');
  await req.getByRole('button', { name: 'Send request' }).click();
  await expect(ashaPage.locator('.toast').filter({ hasText: 'Requested ₹350.00 from Rahul Mehta' })).toBeVisible();

  // Rahul's open app gets it live: a badge, and a notification that says
  // who, how much and why, with View to open it.
  const note = rahulPage.locator('.toast').filter({ hasText: 'Asha Verma requests ₹350.00 for “Cab to airport”' });
  await expect(note).toBeVisible();
  await expect(rahulPage.locator('#pending-badge')).toHaveText('1');
  await expect(rahulPage.locator('#open-requests')).toHaveAccessibleName('Requests, 1 waiting for you');
  await note.getByRole('button', { name: 'View' }).click();
  await expect(rahulPage.getByRole('dialog', { name: 'Requests' })).toBeVisible();
  const row = rahulPage.locator('#rq-in li').first();
  await expect(row).toContainText('Asha Verma requests');
  // The reason is shown in full on its own line, not cut off.
  const reason = row.locator('.rq-reason');
  await expect(reason).toHaveText('Reason: Cab to airport');

  // Asha sees it under "Sent by me".
  const ashaSheet = await openRequests(ashaPage);
  await ashaSheet.getByRole('tab', { name: 'Sent by me' }).click();
  await expect(ashaPage.locator('#rq-out li').first()).toContainText('You asked Rahul Mehta');
  await expect(ashaPage.locator('#rq-out li').first()).toContainText('Cancel request');
  expect(await reason.evaluate((el) => el.scrollWidth <= el.clientWidth && getComputedStyle(el).whiteSpace !== 'nowrap')).toBe(true);

  await row.getByRole('button', { name: 'Pay ₹350.00' }).click();
  const confirm = dialog(rahulPage, 'Pay request');
  await expect(confirm.locator('[data-pin-amount]')).toHaveText('₹350.00');
  await confirm.getByLabel('Enter PIN').fill(PIN);
  await confirm.getByRole('button', { name: 'Pay ₹350.00' }).click();
  await expect(confirm).toBeHidden();
  await expect(rahulPage.locator('#rq-in li').first().locator('.status')).toHaveText('paid');
  await expect(rahulPage.locator('#pending-badge')).toBeHidden();
  await expect(balanceText(rahulPage)).toHaveText('₹650.00');

  // Asha's side: money in, request marked paid.
  await expect(ashaPage.locator('.toast').filter({ hasText: 'Received ₹350.00 from Rahul Mehta' })).toBeVisible();
  await expect(balanceText(ashaPage)).toHaveText('₹350.00');
  await expect(ashaPage.locator('#rq-out li').first().locator('.status')).toHaveText('paid');
});

test('declining a request updates the requester live and moves no money', async ({ request, signedIn }) => {
  const asha = await createUser(request, { name: 'Asha' });
  const rahul = await createUser(request, { name: 'Rahul', balance: 100_00 });
  await request.fetch('/requests', {
    method: 'POST', headers: { Authorization: `Bearer ${asha.token}`, 'Idempotency-Key': crypto.randomUUID() },
    data: { from_handle: rahul.handle, amount: 80_00, note: 'Pizza' },
  });
  const ashaPage = await signedIn(asha);
  const rahulPage = await signedIn(rahul);
  await (await openRequests(ashaPage)).getByRole('tab', { name: 'Sent by me' }).click();

  await openRequests(rahulPage);
  await rahulPage.locator('#rq-in li').first().getByRole('button', { name: 'Decline' }).click();
  await expect(rahulPage.locator('.toast').filter({ hasText: 'Request declined' })).toBeVisible();
  await expect(ashaPage.locator('#rq-out li').first().locator('.status')).toHaveText('declined');
  expect(await balanceOf(request, rahul)).toBe(100_00);
});

test('refund part of a payment I received; the refundable amount shrinks', async ({ request, signedIn }) => {
  const shop = await createUser(request, { name: 'Chai Point' });
  const buyer = await createUser(request, { name: 'Ishaan Roy', balance: 1_000_00 });
  await pay(request, buyer, shop, 1_000_00, { note: 'Order #42' });
  const page = await signedIn(shop);
  await goTab(page, 'History');

  const received = page.locator('#history li').filter({ hasText: 'Ishaan Roy' }).filter({ hasText: 'Received' });
  await received.getByRole('button', { name: 'Refund' }).click();
  let d = dialog(page, 'Refund payment');
  await expect(d.getByLabel('Refund amount')).toHaveValue('1000.00');
  await d.getByLabel('Refund amount').fill('400');
  await d.getByLabel('Enter PIN').fill(PIN);
  await d.getByRole('button', { name: 'Refund' }).click();

  await expect(page.locator('.toast').filter({ hasText: 'Refunded ₹400.00 to Ishaan Roy' })).toBeVisible();
  await expect(balanceText(page)).toHaveText('₹600.00');
  await expect(page.locator('#history li').first()).toContainText('Ishaan Roy');
  await expect(page.locator('#history li').first()).toContainText('Refund sent');

  await received.getByRole('button', { name: 'Refund' }).click();
  d = dialog(page, 'Refund payment');
  await expect(d.getByText('Up to ₹600.00 can be refunded.')).toBeVisible();
  await d.getByLabel('Refund amount').fill('700');
  await d.getByLabel('Enter PIN').fill(PIN);
  await d.getByRole('button', { name: 'Refund' }).click();
  await expect(d.locator('[data-error]')).toHaveText('Enter an amount up to ₹600.00');
  expect(await balanceOf(request, buyer)).toBe(400_00);
});
