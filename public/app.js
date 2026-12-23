'use strict';

// ---------- Small helpers ----------
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uuid = () => crypto.randomUUID();
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rupeesRaw = (paise) => (paise / 100).toLocaleString('en-IN', { style: 'currency', currency: 'INR' });
const rupeesShortRaw = (paise) => (paise / 100).toLocaleString('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: paise % 100 ? 2 : 0 });

// Hide balance: keep the first digit, turn every other digit into *, keep
// the ₹ sign, commas and decimal point so the size is still readable.
// ₹25,750.00 -> ₹2*,***.**
function maskDigits(text) {
  let seen = false;
  return text.replace(/\d/g, (d) => (seen ? '*' : ((seen = true), d)));
}
const masked = () => !!store.pref.masked;
// Amounts on the wallet screens respect "hide balance"; amounts the user is
// typing or confirming in a dialog are always shown in full.
const rupees = (paise) => (masked() ? maskDigits(rupeesRaw(paise)) : rupeesRaw(paise));
const rupeesShort = (paise) => (masked() ? maskDigits(rupeesShortRaw(paise)) : rupeesShortRaw(paise));
const initials = (name) => String(name || '?').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase();

function when(iso) {
  const d = new Date(iso);
  const time = d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' }).toUpperCase();
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return `Today, ${time}`;
  if (d.toDateString() === yesterday.toDateString()) return `Yesterday, ${time}`;
  return `${d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}, ${time}`;
}
const icon = (id, cls = 'icon') => `<svg class="${cls}" aria-hidden="true"><use href="#${id}"/></svg>`;

// "1,250.50" -> 125050 paise. Parsed as text so floating point never touches money.
function toPaise(text) {
  const m = String(text ?? '').replace(/[,\s₹]/g, '').match(/^(\d{1,7})(?:\.(\d{1,2}))?$/);
  if (!m) return null;
  const p = Number(m[1]) * 100 + Number((m[2] || '').padEnd(2, '0'));
  return p > 0 ? p : null;
}

// ---------- Session & preferences ----------
const store = {
  get session() { try { return JSON.parse(localStorage.getItem('wallet.session')); } catch { return null; } },
  set session(v) { v ? localStorage.setItem('wallet.session', JSON.stringify(v)) : localStorage.removeItem('wallet.session'); },
  get pref() { try { return JSON.parse(localStorage.getItem('wallet.prefs')) || {}; } catch { return {}; } },
  setPref(k, v) { localStorage.setItem('wallet.prefs', JSON.stringify({ ...this.pref, [k]: v })); },
};

const state = {
  me: null,
  filter: '',
  recent: [],
  entries: [],
  nextBefore: null,
  requests: { incoming: [], outgoing: [] },
  lastEntryId: 0,
  seenRequests: null,
};

// ---------- Network: safe automatic retries ----------
class NetworkError extends Error {}

// Money calls pass `retry: true`. If the connection drops or the server is
// busy, the SAME Idempotency-Key is sent again, so the server recognises the
// retry and never charges twice.
async function api(method, path, { body, key, retry = false, headers = {}, auth = true } = {}) {
  const attempts = retry ? 4 : 1;
  let warned = false;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(path, {
        method,
        headers: {
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(auth && store.session ? { Authorization: `Bearer ${store.session.token}` } : {}),
          ...(key ? { 'Idempotency-Key': key } : {}),
          ...headers,
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (res.status === 503 && i < attempts - 1) { await sleep(400 * 2 ** i); continue; }
      const data = (res.headers.get('content-type') || '').includes('json') ? await res.json() : null;
      if (res.status === 401 && auth && store.session) {
        signOutLocal('Your session has ended. Please sign in again.');
      }
      return { status: res.status, ok: res.ok, replayed: res.headers.get('Idempotent-Replayed') === 'true', data };
    } catch (err) {
      if (i === attempts - 1) throw new NetworkError('Could not reach the server. Check your connection and try again.');
      if (!warned) { toast('Connection dropped. Retrying safely, you will not be charged twice.', 'info'); warned = true; }
      await sleep(400 * 2 ** i);
    }
  }
}

// ---------- Toasts ----------
// action: optional { label, run } button inside the toast (e.g. "View").
function toast(message, kind = 'success', action = null) {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  const ic = kind === 'success' ? 'i-check' : kind === 'error' ? 'i-x' : kind === 'money' ? 'i-receive' : kind === 'info' ? 'i-bell' : 'i-repeat';
  el.innerHTML = `${icon(ic)}<span class="toast-text">${esc(message)}</span>`;
  if (action) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn btn-ghost btn-sm toast-action';
    b.textContent = action.label;
    b.addEventListener('click', () => { el.remove(); action.run(); });
    el.append(b);
  }
  $('#toasts').append(el);
  // Toasts with a button stay longer so there is time to tap it.
  setTimeout(() => el.remove(), action ? 9000 : 5000);
}

// ---------- Busy buttons (double-tap guard) ----------
async function busy(button, fn) {
  if (button.disabled) return;
  button.disabled = true;
  button.classList.add('is-busy');
  button.setAttribute('aria-busy', 'true');
  try { return await fn(); } finally {
    button.disabled = false;
    button.classList.remove('is-busy');
    button.removeAttribute('aria-busy');
  }
}

function setError(form, message) {
  const el = $('[data-error]', form);
  if (el) el.textContent = message || '';
}

// ---------- Views ----------
function showAuth(message) {
  $('#app-view').hidden = true;
  $('#auth-view').hidden = false;
  if (message) toast(message, 'info');
  $('#su-name').focus();
}

async function showApp() {
  $('#auth-view').hidden = true;
  $('#app-view').hidden = false;
  const { user } = store.session;
  $('#me-first').textContent = user.name.split(/\s+/)[0];
  $('#me-name').textContent = user.name;
  $('#me-handle').textContent = `@${user.handle}`;
  $('#me-avatar').textContent = initials(user.name);
  $('#me-avatar-lg').textContent = initials(user.name);
  route();
  renderHistorySkeleton();
  await Promise.all([loadMe(), loadRecent(), loadHistory(), loadRequests()]);
  connectFeed();
}

// ---------- Views: Home / History / Profile (hash routes, so Back works) ----------
const VIEWS = ['home', 'history', 'profile'];
function route() {
  const view = VIEWS.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'home';
  VIEWS.forEach((v) => { $(`#view-${v}`).hidden = v !== view; });
  $$('.tabbar a').forEach((a) => {
    if (a.dataset.tab === view) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  window.scrollTo({ top: 0 });
}
window.addEventListener('hashchange', () => { if (store.session) route(); });

function signOutLocal(message) {
  feed.stop();
  store.session = null;
  $$('dialog[open]').forEach((d) => d.close());
  showAuth(message);
}

// ---------- Auth ----------
function setupTabs(tablist, onChange) {
  const tabs = $$('[role="tab"]', tablist);
  const select = (tab, via) => {
    tabs.forEach((t) => {
      const on = t === tab;
      t.setAttribute('aria-selected', on);
      t.tabIndex = on ? 0 : -1;
      document.getElementById(t.getAttribute('aria-controls')).hidden = !on;
    });
    onChange?.(tab, via);
  };
  tabs.forEach((t, i) => {
    t.addEventListener('click', () => select(t, 'click'));
    t.addEventListener('keydown', (e) => {
      const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      if (!d) return;
      e.preventDefault();
      const next = tabs[(i + d + tabs.length) % tabs.length];
      select(next, 'key');
      next.focus();
    });
  });
}

// A click or tap goes straight to the first field; arrow keys keep focus on
// the tabs, as the ARIA tabs pattern expects.
setupTabs($('.auth-card [role="tablist"]'), (tab, via) => {
  if (via === 'click') $(tab.id === 'tab-login' ? '#li-handle' : '#su-name').focus();
});

$('#signup-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  setError(form, '');
  const body = { name: $('#su-name').value, handle: $('#su-handle').value, pin: $('#su-pin').value };
  await busy($('button[type="submit"]', form), async () => {
    try {
      const r = await api('POST', '/auth/signup', { body, auth: false });
      if (!r.ok) {
        setError(form, r.data.error.message);
        const field = { INVALID_NAME: '#su-name', INVALID_HANDLE: '#su-handle', HANDLE_TAKEN: '#su-handle', INVALID_PIN: '#su-pin', WEAK_PIN: '#su-pin' }[r.data.error.code];
        if (field) { $(field).setAttribute('aria-invalid', 'true'); $(field).focus(); }
        return;
      }
      $$('input', form).forEach((i) => { i.value = ''; i.removeAttribute('aria-invalid'); });
      store.session = r.data;
      await showApp();
      toast(`Welcome, ${r.data.user.name.split(' ')[0]}! Add money to get started.`);
    } catch (err) { setError(form, err.message); }
  });
});

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  setError(form, '');
  const body = { handle: $('#li-handle').value, pin: $('#li-pin').value };
  await busy($('button[type="submit"]', form), async () => {
    try {
      const r = await api('POST', '/auth/login', { body, auth: false });
      if (!r.ok) { setError(form, r.data.error.message); $('#li-pin').value = ''; $('#li-pin').focus(); return; }
      $$('input', form).forEach((i) => { i.value = ''; });
      store.session = r.data;
      await showApp();
    } catch (err) { setError(form, err.message); }
  });
});

$$('#auth-view input').forEach((i) => i.addEventListener('input', () => i.removeAttribute('aria-invalid')));

$('#logout').addEventListener('click', async () => {
  try { await api('POST', '/auth/logout'); } catch { /* signing out locally anyway */ }
  signOutLocal();
});

// ---------- Balance & limit ----------
async function loadMe() {
  const r = await api('GET', '/me');
  if (r.ok) renderMe(r.data);
}

function renderMe(me) {
  const changed = state.me && state.me.balance !== me.balance;
  state.me = me;
  const el = $('[data-testid="balance"]');
  el.textContent = rupees(me.balance);
  if (changed) { el.classList.remove('is-updated'); void el.offsetWidth; el.classList.add('is-updated'); }
  const pct = Math.min(100, Math.round((me.spent_today / me.daily_limit) * 100));
  $('#limit-text').textContent = `${rupeesShort(me.spent_today)} of ${rupeesShort(me.daily_limit)}`;
  const meter = $('#limit-meter');
  meter.setAttribute('aria-valuenow', pct);
  meter.setAttribute('aria-valuetext', `${pct}% of daily limit used`);
  meter.dataset.level = pct >= 80 ? 'high' : 'ok';
  $('span', meter).style.width = `${pct}%`;
}

// ---------- Activity ----------
function renderHistorySkeleton() {
  $('#history').innerHTML = '<li class="skeleton"></li><li class="skeleton"></li><li class="skeleton"></li>';
}

// Row title is who it was with (like the reference); the line below says what happened.
function entryTitle(e) {
  return e.type === 'TOPUP' ? 'Bank top-up' : (e.counterparty?.name || 'Someone');
}
function entryKind(e) {
  if (e.type === 'TOPUP') return 'Added money';
  if (e.type === 'REFUND') return e.direction === 'DEBIT' ? 'Refund sent' : 'Refund received';
  return e.direction === 'DEBIT' ? 'Paid' : 'Received';
}

function entryRow(e, { isNew = false, actions = false } = {}) {
  const credit = e.direction === 'CREDIT';
  // Home (no actions) shows just the time, like the reference; History adds what happened and the note.
  const sub = (actions ? [entryKind(e), e.note, when(e.created_at)] : [when(e.created_at)]).filter(Boolean).map(esc).join(' · ');
  const refundBtn = actions && e.refundable > 0
    ? `<button class="btn btn-ghost btn-xs" type="button" data-refund="${esc(e.transaction_id)}">${icon('i-undo')}Refund</button>` : '';
  const avatar = e.type === 'TOPUP' ? icon('i-bank') : esc(initials(e.counterparty?.name));
  return `<li class="${isNew ? 'is-new' : ''}" data-entry="${e.entry_id}">
    <span class="avatar soft" aria-hidden="true">${avatar}</span>
    <div class="item-main">
      <p class="item-title">${esc(entryTitle(e))}</p>
      <p class="item-sub">${sub}</p>
    </div>
    <div class="item-side">
      <span class="amount ${credit ? 'credit' : 'debit'}">${credit ? '+' : '−'}${rupeesShort(e.amount)}</span>
      ${refundBtn}
    </div>
  </li>`;
}

const emptyRow = (text) => `<li class="empty">${icon('i-inbox')}<span>${text}</span></li>`;

function renderHistory(newIds = new Set()) {
  const list = $('#history');
  if (!state.entries.length) {
    list.innerHTML = emptyRow(state.filter === 'in' ? 'No money received yet.' : state.filter === 'out' ? 'No payments sent yet.' : 'No activity yet. Add money to get started.');
  } else {
    list.innerHTML = state.entries.map((e) => entryRow(e, { isNew: newIds.has(e.entry_id), actions: true })).join('');
  }
  $('#load-more').hidden = !state.nextBefore;
}

// Home shows the latest few; "See all" goes to History.
async function loadRecent() {
  const r = await api('GET', '/wallet/history?limit=5');
  if (!r.ok) return;
  const before = new Set(state.recent.map((e) => e.entry_id));
  const fresh = before.size ? new Set(r.data.entries.filter((e) => !before.has(e.entry_id)).map((e) => e.entry_id)) : new Set();
  state.recent = r.data.entries;
  renderRecent(fresh);
}

function renderRecent(newIds = new Set()) {
  $('#recent').innerHTML = state.recent.length
    ? state.recent.map((e) => entryRow(e, { isNew: newIds.has(e.entry_id) })).join('')
    : emptyRow('No activity yet. Add money to get started.');
}

async function loadHistory({ append = false } = {}) {
  const params = new URLSearchParams({ limit: '15' });
  if (state.filter) params.set('direction', state.filter);
  if (append && state.nextBefore) params.set('before', state.nextBefore);
  const r = await api('GET', `/wallet/history?${params}`);
  if (!r.ok) return;
  const before = new Set(state.entries.map((e) => e.entry_id));
  state.entries = append ? [...state.entries, ...r.data.entries] : r.data.entries;
  state.nextBefore = r.data.next_before;
  const fresh = append || !before.size ? new Set() : new Set(r.data.entries.filter((e) => !before.has(e.entry_id)).map((e) => e.entry_id));
  renderHistory(fresh);
}

$$('[data-filter]').forEach((b) => b.addEventListener('click', () => {
  $$('[data-filter]').forEach((x) => x.setAttribute('aria-pressed', x === b));
  state.filter = b.dataset.filter;
  state.entries = [];
  renderHistorySkeleton();
  loadHistory();
}));
$('#load-more').addEventListener('click', (e) => busy(e.currentTarget, () => loadHistory({ append: true })));

$('#history').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-refund]');
  if (!btn) return;
  const entry = state.entries.find((x) => x.transaction_id === btn.dataset.refund && x.direction === 'CREDIT');
  if (entry) openRefund(entry);
});

$('#export').addEventListener('click', (e) => busy(e.currentTarget, async () => {
  try {
    const res = await fetch('/wallet/statement.csv', { headers: { Authorization: `Bearer ${store.session.token}` } });
    if (!res.ok) throw new Error();
    const url = URL.createObjectURL(await res.blob());
    const a = Object.assign(document.createElement('a'), { href: url, download: `statement-${store.session.user.handle}.csv` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch { toast('Could not download the statement. Try again.', 'error'); }
}));

// ---------- Requests ----------
setupTabs($('#requests-dialog [role="tablist"]'));

async function loadRequests() {
  const r = await api('GET', '/requests');
  if (!r.ok) return;
  const first = !state.seenRequests;
  state.seenRequests ??= new Set();
  // A request that arrived while the app is open gets a notification that
  // says who is asking, how much and why, with a button to open it.
  for (const rq of r.data.incoming) {
    if (!first && rq.status === 'PENDING' && !state.seenRequests.has(rq.id)) {
      const why = rq.note ? ` for “${rq.note}”` : '';
      toast(`${rq.counterparty.name} requests ${rupees(rq.amount)}${why}`, 'info', { label: 'View', run: openRequestsSheet });
    }
    state.seenRequests.add(rq.id);
  }
  state.requests = r.data;
  renderRequests();
}

// A request is a small card: who and how much on top, the full reason
// (never cut off), then the actions on their own row.
function requestRow(rq, incoming) {
  const who = rq.counterparty;
  let actions = '';
  let status = '';
  if (rq.status === 'PENDING' && incoming) {
    actions = `<div class="rq-actions">
      <button class="btn btn-danger btn-sm" type="button" data-decline="${esc(rq.id)}">Decline</button>
      <button class="btn btn-primary btn-sm" type="button" data-pay-request="${esc(rq.id)}">Pay ${rupees(rq.amount)}</button></div>`;
  } else if (rq.status === 'PENDING') {
    actions = `<div class="rq-actions"><button class="btn btn-ghost btn-sm" type="button" data-cancel="${esc(rq.id)}">Cancel request</button></div>`;
  } else {
    status = `<span class="status ${esc(rq.status)}">${esc(rq.status.toLowerCase())}</span>`;
  }
  const label = incoming ? `${who.name} requests` : `You asked ${who.name}`;
  const reason = rq.note
    ? `<p class="rq-reason"><span class="sr-only">Reason: </span>${esc(rq.note)}</p>`
    : '<p class="rq-reason is-empty">No reason given</p>';
  return `<li class="rq${rq.status === 'PENDING' ? '' : ' is-closed'}" data-request="${esc(rq.id)}">
    <div class="rq-top">
      <span class="avatar soft" aria-hidden="true">${esc(initials(who.name))}</span>
      <div class="item-main">
        <p class="rq-who">${esc(label)}</p>
        <p class="item-sub">${esc(when(rq.created_at))}</p>
      </div>
      <div class="item-side"><span class="amount">${rupees(rq.amount)}</span>${status}</div>
    </div>
    ${reason}
    ${actions}
  </li>`;
}

function renderRequests() {
  const { incoming, outgoing } = state.requests;
  const empty = (text) => `<li class="empty">${icon('i-inbox')}<span>${text}</span></li>`;
  $('#rq-in').innerHTML = incoming.length ? incoming.map((r) => requestRow(r, true)).join('') : empty('Nothing to pay. Requests from others show up here.');
  $('#rq-out').innerHTML = outgoing.length ? outgoing.map((r) => requestRow(r, false)).join('') : empty('Split a bill? Tap Request to ask someone to pay you.');
  const pending = incoming.filter((r) => r.status === 'PENDING').length;
  const badge = $('#pending-badge');
  badge.hidden = !pending;
  badge.textContent = pending > 9 ? '9+' : pending;
  $('#bell-label').textContent = pending ? `Requests, ${pending} waiting for you` : 'Requests';
}

$('#open-requests').addEventListener('click', () => openRequestsSheet());

function openRequestsSheet() {
  const d = $('#requests-dialog');
  if (d.open) return;
  // Open on "To pay" when something is waiting, otherwise keep the last tab.
  if (state.requests.incoming.some((r) => r.status === 'PENDING')) $('#rq-tab-in').click();
  d.showModal();
  $('[role="tab"][aria-selected="true"]', d).focus();
}

$('#requests-dialog').addEventListener('click', async (e) => {
  const pay = e.target.closest('[data-pay-request]');
  const decline = e.target.closest('[data-decline]');
  const cancel = e.target.closest('[data-cancel]');
  if (pay) {
    const rq = state.requests.incoming.find((r) => r.id === pay.dataset.payRequest);
    if (rq) openPayRequest(rq);
  } else if (decline || cancel) {
    const btn = decline || cancel;
    await busy(btn, async () => {
      const id = decline ? decline.dataset.decline : cancel.dataset.cancel;
      try {
        const r = await api('POST', `/requests/${id}/${decline ? 'decline' : 'cancel'}`);
        toast(r.ok ? (decline ? 'Request declined' : 'Request cancelled') : r.data.error.message, r.ok ? 'success' : 'error');
      } catch (err) { toast(err.message, 'error'); }
      await loadRequests();
    });
  }
});

// ---------- Live updates (Server-Sent Events over fetch, so the token stays in a header) ----------
function setLive(mode) {
  const el = $('#live');
  el.dataset.state = mode;
  $('.live-text', el).textContent = { live: 'Live', connecting: 'Connecting…', offline: 'Offline' }[mode];
}

const feed = {
  controller: null,
  timer: null,
  stop() { clearTimeout(this.timer); this.controller?.abort(); this.controller = null; },
};

async function connectFeed() {
  feed.stop();
  if (!store.session) return;
  const controller = new AbortController();
  feed.controller = controller;
  setLive(navigator.onLine ? 'connecting' : 'offline');
  try {
    const res = await fetch('/wallet/events', { headers: { Authorization: `Bearer ${store.session.token}` }, signal: controller.signal });
    if (res.status === 401) return signOutLocal('Your session has ended. Please sign in again.');
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let cut;
      while ((cut = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        const event = /^event: (.+)$/m.exec(block)?.[1];
        const data = /^data: (.+)$/m.exec(block)?.[1];
        if (event && data) onFeedEvent(event, JSON.parse(data));
      }
    }
  } catch (err) {
    if (err.name === 'AbortError') return;
  }
  if (feed.controller === controller && store.session) {
    setLive(navigator.onLine ? 'connecting' : 'offline');
    feed.timer = setTimeout(connectFeed, 2000);
  }
}

function onFeedEvent(event, data) {
  if (event === 'ready') {
    setLive('live');
    renderMe(data);
    state.lastEntryId = data.last_entry_id;
  } else if (event === 'update') {
    renderMe(data);
    for (const e of data.new_entries) {
      if (e.direction === 'CREDIT' && e.type !== 'TOPUP' && e.entry_id > state.lastEntryId) {
        toast(`${e.type === 'REFUND' ? 'Refund' : 'Received'} ${rupees(e.amount)} from ${e.counterparty.name}`, 'money');
      }
    }
    state.lastEntryId = Math.max(state.lastEntryId, data.last_entry_id);
    loadRecent();
    loadHistory();
    loadRequests();
  } else if (event === 'signed_out') {
    signOutLocal('You were signed out.');
  }
}

function updateOnline() {
  $('#offline').hidden = navigator.onLine;
  if (!store.session) return;
  if (navigator.onLine) connectFeed(); else { feed.stop(); setLive('offline'); }
}
window.addEventListener('online', updateOnline);
window.addEventListener('offline', updateOnline);

// ---------- Dialog plumbing ----------
$$('[data-open]').forEach((b) => b.addEventListener('click', () => openDialog(b.dataset.open)));
$$('dialog [data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));
$$('dialog').forEach((d) => {
  d.addEventListener('click', (e) => { if (e.target === d) d.close(); }); // click on the scrim
  d.addEventListener('close', () => resetDialog(d));
});

function openDialog(id) {
  const d = document.getElementById(id);
  resetDialog(d);
  d.showModal();
  $('input:not([type="hidden"])', d)?.focus();
}

function resetDialog(d) {
  $$('form', d).forEach((f) => { f.reset(); setError(f, ''); });
  $$('input', d).forEach((i) => i.removeAttribute('aria-invalid'));
  $$('.recipient', d).forEach((r) => { r.textContent = ''; r.className = 'recipient'; });
  if (d.id === 'send-dialog') showSendStep('details');
}

// Amount chips fill the amount field.
document.addEventListener('click', (e) => {
  const chip = e.target.closest('[data-chip]');
  if (!chip) return;
  const input = document.getElementById(chip.parentElement.dataset.amountFor);
  input.value = chip.dataset.chip;
  input.focus();
});

// Show who a handle belongs to before any money moves (wrong-recipient protection).
function watchRecipient(input, status, onResolved) {
  let timer;
  let seq = 0;
  input.addEventListener('input', () => {
    clearTimeout(timer);
    onResolved(null);
    const handle = input.value.trim().replace(/^@/, '');
    status.className = 'recipient';
    status.textContent = '';
    if (handle.length < 3) return;
    timer = setTimeout(async () => {
      const mine = ++seq;
      if (handle.toLowerCase() === store.session.user.handle) {
        status.className = 'recipient bad';
        status.textContent = "That's you. Pick someone else.";
        return;
      }
      try {
        const r = await api('GET', `/users/resolve?handle=${encodeURIComponent(handle)}`);
        if (mine !== seq) return;
        if (r.ok) {
          status.className = 'recipient ok';
          status.innerHTML = `${icon('i-check', 'icon icon-inline')}${esc(r.data.user.name)}`;
          onResolved(r.data.user);
        } else {
          status.className = 'recipient bad';
          status.textContent = 'No one has that handle.';
        }
      } catch { /* offline: leave it unresolved */ }
    }, 300);
  });
}

// ---------- Add money ----------
$('#topup-form').addEventListener('submit', async (e) => {
  if (e.submitter?.value === 'cancel') return; // the close button
  e.preventDefault();
  const form = e.currentTarget;
  const amount = toPaise($('#topup-amount').value);
  if (!amount) { setError(form, 'Enter an amount, like 500 or 499.50'); $('#topup-amount').setAttribute('aria-invalid', 'true'); return; }
  setError(form, '');
  const key = uuid();
  await busy(e.submitter, async () => {
    try {
      const r = await api('POST', '/wallet/topup', { body: { amount }, key, retry: true });
      if (r.status !== 201) return setError(form, r.data.error.message);
      $('#topup-dialog').close();
      toast(`Added ${rupees(amount)} to your wallet`);
      refreshAfterMoney(r.data.balance);
    } catch (err) { setError(form, err.message); }
  });
});

function refreshAfterMoney(balance) {
  if (state.me && typeof balance === 'number') renderMe({ ...state.me, balance });
  loadMe();
  loadRecent();
  loadHistory();
}

// ---------- Send money: details -> review + PIN -> done ----------
const send = { recipient: null, amount: 0, note: '', key: null };

function showSendStep(step) {
  $('#send-step-details').hidden = step !== 'details';
  $('#send-step-confirm').hidden = step !== 'confirm';
  $('#send-step-done').hidden = step !== 'done';
  $('#send-title').textContent = step === 'confirm' ? 'Review payment' : step === 'done' ? 'Payment sent' : 'Send money';
  if (step === 'details') { send.recipient = null; send.key = null; }
}

watchRecipient($('#send-to'), $('#send-to-status'), (u) => { send.recipient = u; });

$('#send-step-details').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  setError(form, '');
  const amount = toPaise($('#send-amount').value);
  if (!send.recipient) {
    // The user may have typed fast: resolve once more before complaining.
    const handle = $('#send-to').value.trim().replace(/^@/, '');
    const r = handle && handle.toLowerCase() !== store.session.user.handle
      ? await api('GET', `/users/resolve?handle=${encodeURIComponent(handle)}`) : null;
    if (r?.ok) send.recipient = r.data.user;
    else { $('#send-to').setAttribute('aria-invalid', 'true'); $('#send-to').focus(); return setError(form, 'Enter the handle of the person you want to pay.'); }
  }
  if (!amount) { $('#send-amount').setAttribute('aria-invalid', 'true'); $('#send-amount').focus(); return setError(form, 'Enter an amount, like 250 or 99.50'); }
  if (state.me && amount > state.me.balance) {
    $('#send-amount').setAttribute('aria-invalid', 'true');
    return setError(form, `You have ${rupees(state.me.balance)}. Add money or send less.`);
  }
  send.amount = amount;
  send.note = $('#send-note').value.trim();
  send.key = uuid(); // one key per payment attempt; automatic retries reuse it
  const c = $('#send-step-confirm');
  $('[data-review-amount]', c).textContent = rupeesRaw(amount);
  $('[data-review-name]', c).textContent = send.recipient.name;
  $('[data-review-handle]', c).textContent = `@${send.recipient.handle}`;
  $('[data-review-avatar]', c).textContent = initials(send.recipient.name);
  $('[data-review-note]', c).textContent = send.note ? `“${send.note}”` : '';
  $('[data-pay-label]', c).textContent = `Pay ${rupeesRaw(amount)}`;
  setError(c, '');
  showSendStep('confirm');
  $('#send-pin').value = '';
  $('#send-pin').focus();
});

$('#send-step-confirm [data-back]').addEventListener('click', () => {
  $('#send-step-details').hidden = false;
  $('#send-step-confirm').hidden = true;
  $('#send-title').textContent = 'Send money';
  $('#send-amount').focus();
});

$('#send-step-confirm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const pin = $('#send-pin').value;
  if (!/^\d{4,6}$/.test(pin)) { setError(form, 'Enter your 4-6 digit PIN'); $('#send-pin').focus(); return; }
  setError(form, '');
  await busy($('[data-pay-label]', form), async () => {
    try {
      const r = await api('POST', '/wallet/pay', {
        body: { to_handle: send.recipient.handle, amount: send.amount, note: send.note || undefined, pin },
        key: send.key, retry: true,
      });
      if (r.status === 201) {
        $('[data-done-title]').textContent = `Paid ${rupeesRaw(send.amount)} to ${send.recipient.name}`;
        $('[data-done-ref]').textContent = `Ref ${r.data.transaction.id.slice(4, 16)}`;
        showSendStep('done');
        $('#send-step-done [data-close]').focus();
        refreshAfterMoney(r.data.balance);
        return;
      }
      // A remembered failure (422) is tied to this key; a fresh attempt needs a fresh key.
      if (r.status === 422) send.key = uuid();
      setError(form, r.data.error.message + (r.data.error.code === 'PIN_LOCKED' && r.data.error.locked_until
        ? ` Try again after ${new Date(r.data.error.locked_until).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}.` : ''));
      $('#send-pin').value = '';
      $('#send-pin').focus();
    } catch (err) { setError(form, err.message); }
  });
});

// ---------- Request money ----------
let requestPayer = null;
watchRecipient($('#request-from'), $('#request-from-status'), (u) => { requestPayer = u; });

$('#request-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  setError(form, '');
  const amount = toPaise($('#request-amount').value);
  const handle = $('#request-from').value.trim().replace(/^@/, '');
  if (!handle) { $('#request-from').setAttribute('aria-invalid', 'true'); return setError(form, 'Enter who should pay you.'); }
  if (!amount) { $('#request-amount').setAttribute('aria-invalid', 'true'); return setError(form, 'Enter an amount, like 250 or 99.50'); }
  await busy(e.submitter, async () => {
    try {
      const r = await api('POST', '/requests', {
        body: { from_handle: handle, amount, note: $('#request-note').value.trim() || undefined },
        key: uuid(), retry: true,
      });
      if (!r.ok) return setError(form, r.data.error.message);
      $('#request-dialog').close();
      toast(`Requested ${rupees(amount)} from ${requestPayer?.name || '@' + handle}`);
      $('#rq-tab-out').click();
      loadRequests();
    } catch (err) { setError(form, err.message); }
  });
});

// ---------- PIN dialog: pay a request / refund ----------
let pinAction = null;

function openPinDialog({ title, label, amount, who, submit, refundMax, run }) {
  const d = $('#pin-dialog');
  resetDialog(d);
  $('#pin-title').textContent = title;
  $('[data-pin-label]', d).textContent = label;
  $('[data-pin-amount]', d).textContent = rupeesRaw(amount);
  $('[data-pin-name]', d).textContent = who.name;
  $('[data-pin-handle]', d).textContent = who.handle ? `@${who.handle}` : '';
  $('[data-pin-avatar]', d).textContent = initials(who.name);
  $('[data-pin-submit]', d).textContent = submit;
  const refundField = $('[data-refund-field]', d);
  refundField.hidden = !refundMax;
  if (refundMax) {
    $('#refund-amount').value = (refundMax / 100).toFixed(2);
    $('[data-refund-help]', d).textContent = `Up to ${rupeesRaw(refundMax)} can be refunded.`;
  }
  pinAction = { run, key: uuid(), refundMax };
  d.showModal();
  (refundMax ? $('#refund-amount') : $('#pin-input')).focus();
}

$('#pin-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const pin = $('#pin-input').value;
  let amount;
  if (pinAction.refundMax) {
    amount = toPaise($('#refund-amount').value);
    if (!amount || amount > pinAction.refundMax) {
      $('#refund-amount').setAttribute('aria-invalid', 'true');
      return setError(form, `Enter an amount up to ${rupeesRaw(pinAction.refundMax)}`);
    }
  }
  if (!/^\d{4,6}$/.test(pin)) { $('#pin-input').focus(); return setError(form, 'Enter your 4-6 digit PIN'); }
  setError(form, '');
  await busy($('[data-pin-submit]', form), async () => {
    try {
      const r = await pinAction.run({ pin, amount, key: pinAction.key });
      if (r.status === 201) {
        $('#pin-dialog').close();
        return;
      }
      if (r.status === 422) pinAction.key = uuid();
      setError(form, r.data.error.message);
      $('#pin-input').value = '';
      $('#pin-input').focus();
    } catch (err) { setError(form, err.message); }
  });
});

function openPayRequest(rq) {
  openPinDialog({
    title: 'Pay request', label: `${rq.counterparty.name} is asking for`, amount: rq.amount, who: rq.counterparty,
    submit: `Pay ${rupeesRaw(rq.amount)}`,
    run: async ({ pin, key }) => {
      const r = await api('POST', `/requests/${rq.id}/pay`, { body: { pin }, key, retry: true });
      if (r.status === 201) { toast(`Paid ${rupees(rq.amount)} to ${rq.counterparty.name}`); refreshAfterMoney(r.data.balance); loadRequests(); }
      if (r.status === 409) { loadRequests(); }
      return r;
    },
  });
}

function openRefund(entry) {
  openPinDialog({
    title: 'Refund payment', label: `Send money back to ${entry.counterparty.name}`, amount: entry.amount, who: entry.counterparty,
    submit: 'Refund', refundMax: entry.refundable,
    run: async ({ pin, amount, key }) => {
      const r = await api('POST', `/transactions/${entry.transaction_id}/refund`, { body: { amount, pin }, key, retry: true });
      if (r.status === 201) { toast(`Refunded ${rupees(amount)} to ${entry.counterparty.name}`); refreshAfterMoney(r.data.balance); }
      return r;
    },
  });
}

// ---------- Preferences: solid mode, hide balance ----------
function applyPrefs() {
  const p = store.pref;
  const solid = !!p.solid;
  if (solid) document.documentElement.dataset.transparency = 'reduce';
  else delete document.documentElement.dataset.transparency;
  const t = $('#toggle-transparency');
  t.setAttribute('aria-pressed', solid);
  t.title = solid ? 'Use glass effects' : 'Reduce transparency';
  const masked = !!p.masked;
  $('#app-view').classList.toggle('is-masked', masked);
  const b = $('#toggle-balance');
  b.setAttribute('aria-pressed', masked);
  b.title = masked ? 'Show balance' : 'Hide balance';
  $('.sr-only', b).textContent = masked ? 'Show balance' : 'Hide balance';
  $('use', b).setAttribute('href', masked ? '#i-eye-off' : '#i-eye');
  // Re-draw every amount on the wallet screens in the new format.
  if (state.me) renderMe(state.me);
  renderRecent();
  if (state.entries.length) renderHistory();
  renderRequests();
}
$('#toggle-transparency').addEventListener('click', () => { store.setPref('solid', !store.pref.solid); applyPrefs(); });
$('#toggle-balance').addEventListener('click', () => { store.setPref('masked', !store.pref.masked); applyPrefs(); });

// ---------- Admin: reconciliation ----------
$('#reconcile-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const out = $('#reconcile-result');
  await busy($('button', e.currentTarget), async () => {
    try {
      const r = await api('GET', '/admin/reconcile', { headers: { 'X-Admin-Token': $('#admin-token').value }, auth: false });
      if (r.status === 401) { out.innerHTML = '<p class="bad">Wrong admin token.</p>'; return; }
      const t = r.data.totals;
      out.innerHTML = `<p class="${r.data.ok ? 'ok' : 'bad'}">${r.data.ok ? 'Books balance. Every rupee is accounted for.' : 'Mismatch found. See problems below.'}</p>
        <dl>
          <div><dt>Ledger sum</dt><dd>${t.ledger_sum}</dd></div>
          <div><dt>In all wallets</dt><dd>${rupees(t.money_in_user_wallets)}</dd></div>
          <div><dt>Received from banks</dt><dd>${rupees(t.money_received_from_banks)}</dd></div>
          <div><dt>Transactions</dt><dd>${t.completed} done · ${t.failed} failed</dd></div>
        </dl>${r.data.ok ? '' : `<pre>${esc(JSON.stringify(r.data.problems, null, 2))}</pre>`}`;
    } catch (err) { out.innerHTML = `<p class="bad">${esc(err.message)}</p>`; }
  });
});

// ---------- Start ----------
applyPrefs();
$('#offline').hidden = navigator.onLine;
if (store.session) showApp(); else showAuth();
