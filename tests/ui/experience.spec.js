// Design-quality checks: accessibility, glass contrast, solid mode, privacy,
// offline handling, keyboard use, phone layout and touch targets.
import AxeBuilder from '@axe-core/playwright';
import { test, expect, createUser, balanceText, dialog, goTab, pay } from '../support/helpers.js';
import { decodePng, worstContrast } from '../support/png.js';

const axe = (page) => new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']);
const serious = (results) => results.violations
  .filter((v) => v.impact === 'serious' || v.impact === 'critical')
  .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);

test('no serious accessibility violations on sign-in, home, history, profile and the send dialog', async ({ page, request, signedIn }) => {
  test.slow(); // five full axe scans
  await page.goto('/');
  expect(serious(await axe(page).analyze())).toEqual([]);

  const user = await createUser(request, { balance: 500_00 });
  const app = await signedIn(user);
  expect(serious(await axe(app).analyze())).toEqual([]);
  await goTab(app, 'History');
  expect(serious(await axe(app).analyze())).toEqual([]);
  await goTab(app, 'Profile');
  expect(serious(await axe(app).analyze())).toEqual([]);
  await goTab(app, 'Home');

  await app.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(dialog(app, 'Send money')).toBeVisible();
  expect(serious(await axe(app).include('#send-dialog').analyze())).toEqual([]);
});

test('text on the glass balance card stays readable (measured on the rendered pixels)', async ({ request, signedIn }) => {
  const user = await createUser(request, { balance: 12_345_67 });
  const page = await signedIn(user);
  const card = page.locator('.balance-card');
  await expect(card).toBeVisible();

  // Each text, its colour as rendered (white at the alpha the CSS uses), and the minimum ratio.
  const checks = [
    { sel: '.eyebrow', alpha: 0.92, min: 4.5 },
    { sel: '[data-testid="balance"]', alpha: 1, min: 4.5 },
  ];
  for (const { sel, alpha, min } of checks) {
    const el = card.locator(sel);
    // Hide only the letters, then sample what is behind them: glass + scene.
    await el.evaluate((node) => { node.style.color = 'transparent'; });
    const png = decodePng(await el.screenshot());
    await el.evaluate((node) => { node.style.color = ''; });
    const ratio = worstContrast(png, [255, 255, 255, alpha]);
    expect(ratio, `${sel} contrast ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(min);
  }
});

test('reduce transparency turns glass into solid surfaces and is remembered', async ({ request, signedIn }) => {
  const page = await signedIn(await createUser(request));
  const filterOf = () => page.locator('.balance-card').evaluate((el) => getComputedStyle(el).backdropFilter);
  expect(await filterOf()).toContain('blur');

  await goTab(page, 'Profile');
  await page.getByRole('button', { name: /^Reduce transparency/ }).click();
  await expect(page.locator('#toggle-transparency')).toHaveAttribute('aria-pressed', 'true');
  expect(await filterOf()).toBe('none');

  await page.reload();
  await expect(page.locator('#toggle-transparency')).toHaveAttribute('aria-pressed', 'true');
  expect(await filterOf()).toBe('none');
});

test('hide balance keeps only the first digit of every amount, everywhere, and is remembered', async ({ request, signedIn }) => {
  const me = await createUser(request, { name: 'Asha', balance: 25_750_00 });
  const friend = await createUser(request, { name: 'Mira Shah' });
  await pay(request, me, friend, 250_00, { note: 'Lunch' });
  const page = await signedIn(me);
  await expect(balanceText(page)).toHaveText('₹25,500.00');

  await page.getByRole('button', { name: 'Hide balance' }).click();
  await expect(page.getByRole('button', { name: 'Show balance' })).toHaveAttribute('aria-pressed', 'true');
  // Symbols, commas and the decimal point stay so the size is still readable.
  await expect(balanceText(page)).toHaveText('₹2*,***.**');
  await expect(page.locator('#recent li').first().locator('.amount')).toHaveText('−₹2**');
  await expect(page.locator('#recent li').last().locator('.amount')).toHaveText('+₹2*,***');
  // Nothing is just blurred: the real digits are not in the page at all.
  expect(await page.locator('#view-home').innerText()).not.toMatch(/25,500|250|25,750/);

  await goTab(page, 'History');
  await expect(page.locator('#history li').first().locator('.amount')).toHaveText('−₹2**');
  await goTab(page, 'Profile');
  await expect(page.locator('#limit-text')).toHaveText('₹2** of ₹1,**,***');

  // Remembered after a reload, and dialogs still show the full amount being paid.
  await page.reload();
  await expect(page.locator('#view-profile')).toBeVisible(); // reload keeps the tab
  await goTab(page, 'Home');
  await expect(balanceText(page)).toHaveText('₹2*,***.**');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const d = dialog(page, 'Send money');
  await d.getByLabel('To', { exact: true }).fill(friend.handle);
  await expect(d.locator('#send-to-status')).toHaveText('Mira Shah');
  await d.getByLabel('Amount').fill('120');
  await d.getByRole('button', { name: 'Review payment' }).click();
  await expect(dialog(page, 'Review payment').locator('[data-review-amount]')).toHaveText('₹120.00');
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Show balance' }).click();
  await expect(balanceText(page)).toHaveText('₹25,500.00');
  await expect(page.locator('#recent li').first().locator('.amount')).toHaveText('−₹250');
});

test('home is laid out like the reference: greeting, balance card, three tiles, recent activity, tab bar', async ({ request, signedIn }) => {
  const me = await createUser(request, { name: 'Asha Verma', balance: 4_250_00 });
  const page = await signedIn(me);

  await expect(page.getByRole('heading', { name: 'Hi, Asha' })).toBeVisible();
  const tiles = page.getByRole('navigation', { name: 'Quick actions' }).getByRole('button');
  await expect(tiles).toHaveText(['Add money', 'Send', 'Request']);
  await expect(page.getByRole('heading', { name: 'Recent activity' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link')).toHaveText(['Home', 'History', 'Profile']);
  await expect(page.getByRole('link', { name: 'Home', exact: true })).toHaveAttribute('aria-current', 'page');

  // Top-to-bottom order matches the picture.
  const top = (sel) => page.locator(sel).evaluate((el) => el.getBoundingClientRect().top);
  const order = [await top('.greet'), await top('.balance-card'), await top('.tiles'), await top('.recent')];
  expect([...order].sort((a, b) => a - b)).toEqual(order);
  // The three tiles sit side by side in one row.
  const tops = await tiles.evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));
  expect(new Set(tops).size).toBe(1);
  // The tab bar stays pinned to the bottom of the screen.
  const bar = await page.locator('.tabbar').boundingBox();
  const vh = page.viewportSize().height;
  expect(bar.y + bar.height).toBeGreaterThan(vh - 40);

  // Tabs switch views and the browser Back button works.
  await page.getByRole('link', { name: 'History', exact: true }).click();
  await expect(page.locator('#view-history')).toBeVisible();
  await expect(page.locator('#view-home')).toBeHidden();
  await page.goBack();
  await expect(page.locator('#view-home')).toBeVisible();
});

test('going offline shows a banner and the live status; coming back reconnects', async ({ request, signedIn }) => {
  const page = await signedIn(await createUser(request));
  await page.context().setOffline(true);
  await expect(page.locator('#offline')).toBeVisible();
  await expect(page.locator('#offline')).toContainText('nothing will be charged twice');
  await expect(page.locator('#live')).toHaveAttribute('data-state', 'offline');

  await page.context().setOffline(false);
  await expect(page.locator('#offline')).toBeHidden();
  await expect(page.locator('#live')).toHaveAttribute('data-state', 'live');
});

test('keyboard: open Send with Enter, close with Escape, focus returns to the button', async ({ request, signedIn }) => {
  const page = await signedIn(await createUser(request));
  const send = page.getByRole('button', { name: 'Send', exact: true });
  await send.focus();
  await page.keyboard.press('Enter');
  const d = dialog(page, 'Send money');
  await expect(d).toBeVisible();
  await expect(d.getByLabel('To', { exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(d).toBeHidden();
  await expect(send).toBeFocused();
});

test('no sideways scrolling, and touch targets are big enough', async ({ page, request, signedIn, isMobile }) => {
  const noOverflow = (p) => p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  await page.goto('/');
  expect(await noOverflow(page)).toBe(true);

  const app = await signedIn(await createUser(request, { balance: 100_00 }));
  expect(await noOverflow(app)).toBe(true);

  const minHeight = isMobile ? 44 : 36;
  const small = await app.locator('button:visible').evaluateAll((buttons, min) =>
    buttons.map((b) => ({ label: b.textContent.trim() || b.getAttribute('title'), h: b.getBoundingClientRect().height }))
      .filter((b) => b.h < min), minHeight);
  expect(small).toEqual([]);

  await app.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(dialog(app, 'Send money')).toBeVisible();
  expect(await noOverflow(app)).toBe(true);
});
