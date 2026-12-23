import { randomUUID } from 'node:crypto';
import { test as base, expect } from '@playwright/test';
import { ADMIN_TOKEN, PIN } from './env.js';

export { expect, PIN };
export const key = () => randomUUID();

export function uniqueHandle(prefix = 'u') {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 10)}`.toLowerCase();
}

// Thin JSON client over Playwright's APIRequestContext.
export async function call(request, method, path, { token, idem, body, headers = {} } = {}) {
  const res = await request.fetch(path, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(idem ? { 'Idempotency-Key': idem } : {}),
      ...headers,
    },
    data: body,
  });
  const type = res.headers()['content-type'] || '';
  return { status: res.status(), headers: res.headers(), body: type.includes('json') ? await res.json() : await res.text() };
}

// Creates a user straight through the API, optionally with money in the wallet.
export async function createUser(request, { name = 'Test User', prefix = 'u', balance = 0, pin = PIN } = {}) {
  const handle = uniqueHandle(prefix);
  const r = await call(request, 'POST', '/auth/signup', { body: { name, handle, pin } });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const user = { ...r.body.user, token: r.body.token, pin, session: r.body };
  let left = balance;
  while (left > 0) {
    const amount = Math.min(left, 10_000_000);
    const t = await call(request, 'POST', '/wallet/topup', { token: user.token, idem: key(), body: { amount } });
    expect(t.status).toBe(201);
    left -= amount;
  }
  return user;
}

export const balanceOf = async (request, user) =>
  (await call(request, 'GET', '/wallet/balance', { token: user.token })).body.balance;

export const reconcile = async (request) =>
  (await call(request, 'GET', '/admin/reconcile', { headers: { 'X-Admin-Token': ADMIN_TOKEN } })).body;

export const pay = (request, from, to, amount, extra = {}) =>
  call(request, 'POST', '/wallet/pay', {
    token: from.token, idem: extra.idem ?? key(),
    body: { to_handle: to.handle, amount, pin: extra.pin ?? from.pin, note: extra.note },
  });

// Keep UI tests deterministic and offline: web fonts fall back to system fonts.
async function blockFonts(context) {
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (route) => route.abort());
}

// Opens the app already signed in as `user` in its own browser context.
export async function openAs(browser, user, contextOptions = {}) {
  const context = await browser.newContext(contextOptions);
  await blockFonts(context);
  await context.addInitScript((session) => {
    if (!sessionStorage.getItem('e2e-seeded')) {
      localStorage.setItem('wallet.session', JSON.stringify(session));
      sessionStorage.setItem('e2e-seeded', '1');
    }
  }, user.session);
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.locator('#live')).toHaveAttribute('data-state', 'live');
  return { context, page };
}

export const test = base.extend({
  context: async ({ context }, use) => {
    await blockFonts(context);
    await use(context);
  },
  // Opens the app signed in as `user`, with the current project's device
  // settings, in its own context (call it twice for two people at once).
  signedIn: async ({ browser, baseURL, viewport, userAgent, isMobile, hasTouch, deviceScaleFactor }, use) => {
    const opened = [];
    await use(async (user) => {
      const o = await openAs(browser, user, { baseURL, viewport, userAgent, isMobile, hasTouch, deviceScaleFactor, acceptDownloads: true });
      opened.push(o.context);
      return o.page;
    });
    for (const c of opened) await c.close();
  },
});

export const dialog = (page, name) => page.getByRole('dialog', { name });

export const balanceText = (page) => page.getByTestId('balance');
export const inr = (paise) => (paise / 100).toLocaleString('en-IN', { style: 'currency', currency: 'INR' });

// The app has three tabs in a bottom bar: Home, History, Profile.
export async function goTab(page, name) {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name, exact: true }).click();
  await expect(page.locator(`#view-${name.toLowerCase()}`)).toBeVisible();
}

// Payment requests live in a sheet opened from the bell on Home.
export async function openRequests(page) {
  await page.locator('#open-requests').click();
  const sheet = page.getByRole('dialog', { name: 'Requests' });
  await expect(sheet).toBeVisible();
  return sheet;
}
