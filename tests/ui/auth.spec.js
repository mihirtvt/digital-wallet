import { test, expect, createUser, uniqueHandle, balanceText, goTab, PIN } from '../support/helpers.js';

test('sign up: a weak PIN is refused inline, then the new account opens on an empty wallet', async ({ page }) => {
  const handle = uniqueHandle('meera');
  await page.goto('/');
  await page.getByLabel('Full name').fill('Meera Iyer');
  await page.getByLabel('Choose a handle').fill(handle);
  await page.getByLabel('Set a payment PIN').fill('1234');
  await page.getByRole('button', { name: 'Create account' }).click();

  await expect(page.locator('#signup-form [data-error]')).toHaveText(/too easy to guess/);
  await expect(page.getByLabel('Set a payment PIN')).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByLabel('Set a payment PIN')).toBeFocused();

  await page.getByLabel('Set a payment PIN').fill(PIN);
  await page.getByRole('button', { name: 'Create account' }).click();

  await expect(balanceText(page)).toHaveText('₹0.00');
  await expect(page.locator('#me-handle')).toHaveText(`@${handle}`);
  await expect(page.locator('#recent')).toContainText('No activity yet. Add money to get started.');
  await expect(page.getByRole('heading', { name: /^Hi, Meera$/ })).toBeVisible();
  await expect(page.locator('#live')).toHaveAttribute('data-state', 'live');
});

test('a taken handle is reported on the handle field', async ({ page, request }) => {
  const existing = await createUser(request);
  await page.goto('/');
  await page.getByLabel('Full name').fill('Copycat');
  await page.getByLabel('Choose a handle').fill(existing.handle);
  await page.getByLabel('Set a payment PIN').fill(PIN);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.locator('#signup-form [data-error]')).toHaveText(`@${existing.handle} is already taken`);
  await expect(page.getByLabel('Choose a handle')).toHaveAttribute('aria-invalid', 'true');
});

test('sign out, then sign back in with handle and PIN; a wrong PIN says how many tries are left', async ({ request, signedIn }) => {
  const user = await createUser(request, { name: 'Kabir Das', balance: 321_00 });
  const page = await signedIn(user);
  await expect(balanceText(page)).toHaveText('₹321.00');

  await goTab(page, 'Profile');
  await page.getByRole('button', { name: /^Sign out/ }).click();
  await expect(page.getByRole('heading', { name: /Pay anyone in seconds/ })).toBeVisible();

  await page.getByRole('tab', { name: 'Sign in' }).click();
  await page.getByLabel('Handle', { exact: true }).fill(user.handle);
  await page.getByLabel('PIN', { exact: true }).fill('1397');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.locator('#login-form [data-error]')).toHaveText('Wrong PIN. 4 attempts left.');

  await page.getByLabel('PIN', { exact: true }).fill(PIN);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(balanceText(page)).toHaveText('₹321.00');
});

test('auth tabs work with the keyboard (arrow keys move between tabs)', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('tab', { name: 'Create account' }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: 'Sign in' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tab', { name: 'Sign in' })).toBeFocused();
  await expect(page.locator('#login-form')).toBeVisible();
  await expect(page.locator('#signup-form')).toBeHidden();
});
