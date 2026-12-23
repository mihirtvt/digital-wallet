# Digital Wallet

A wallet where people add money from a bank, pay each other (or shops), request money, refund payments, and see their
balance and history, live. It has a dark, natural-blue glass interface that works on a phone and on a desktop.

The app has three tabs in a bottom bar:
- **Home**: a greeting with a request bell, the balance card, three tiles (Add money / Send / Request) and recent activity.
- **History**: the full list with filters, refunds and the CSV statement.
- **Profile**: the daily limit, reduce transparency, sign out, and the admin reconciliation check.

Mobile networks are unreliable, so the same request often arrives twice. The service guarantees:

| Rule from the problem statement | How it is guaranteed |
|---|---|
| A request sent twice is carried out once | `Idempotency-Key` header + `UNIQUE(user_id, idempotency_key)` in the database; the app retries with the same key |
| A balance never goes below zero | One conditional `UPDATE … WHERE balance >= amount` + a `CHECK (balance >= 0)` constraint |
| Many payments at the same moment leave every balance correct | Each payment is one database transaction that takes the write lock first (`BEGIN IMMEDIATE`) |
| Every rupee is traceable at the end of the day | Append-only double-entry ledger (triggers block edits) + `/admin/reconcile` + CSV statements |

## Real-world problems this solves, beyond the core

| Problem people actually hit | Feature |
|---|---|
| **"Did my payment go through?"** The network drops after the server took the money | The app retries automatically **with the same key** and says so ("Retrying safely, you will not be charged twice"). It is tested by cutting the connection mid-payment. |
| **Paying the wrong person** | People pay a **handle** (`@asha`, like a UPI id). The recipient's **name is shown before the PIN step**, and paying yourself is blocked. |
| **Stolen or borrowed phone** | A **payment PIN** on every outgoing payment, refund and request payment. **5 wrong tries lock it for 15 min**, counted atomically so parallel guessing can't get around it. Obvious PINs (1234, 0000, 1111) are refused at sign-up. |
| **Fraud and fat-finger mistakes** | A **daily sending limit** (₹1,00,000 per IST day by default), enforced under the write lock so payments sent at the same moment can't get past it. A progress meter shows how much is used. |
| **Splitting bills, collecting money** | **Payment requests**: ask someone for money, and they pay with their PIN or decline. If several devices pay the same request at once, exactly one pays. |
| **Wrong amount, returned goods** | **Refunds** by the receiver, in full or in parts, never more than the original in total (also under concurrency). |
| **Not knowing money arrived** | A **live feed** (Server-Sent Events): balance, activity and requests update and a toast appears without reloading. |
| **Phone loses signal** | An **offline banner** with a live connection pill; the feed reconnects on its own. |
| **Checking balance in public** | **Hide balance**: every amount shows only its first digit (₹25,750.00 → ₹2\*,\*\*\*.\*\*). |
| **Accounting and taxes** | **CSV statement** download. Cells a user typed that start with `= + - @` are neutralised, so a malicious note can't run as an Excel formula ("CSV injection"). |
| **Glass is hard to read for some people** | A **reduce-transparency** switch for solid surfaces, plus support for the system's reduced-motion and forced-colours settings. |

## Run it

Needs **Node.js 22.13+** (tested on Node 24). The server itself has **no dependencies**: it uses Node's built-in HTTP
server and SQLite.

```bash
npm start                      # http://localhost:3000
npm install                    # only for the tests (Playwright + axe)
npx playwright install chromium
npm test                       # all Playwright tests: API + desktop UI + mobile UI
```

### Deploy on Render

The repository includes a [render.yaml](render.yaml) blueprint.

1. On [render.com](https://render.com), choose **New → Blueprint** and pick this GitHub repository.
2. Click **Apply**. Render installs, starts `npm start`, and checks `/health`. The app is then live at `https://digital-wallet-xxxx.onrender.com`.
3. The admin reconciliation token is generated for you: find `ADMIN_TOKEN` under the service's **Environment** tab.

On the free plan, the service sleeps after about 15 minutes without visits; the first visit after that takes about a minute to wake it.
The database is reset when it restarts or sleeps, because free services have no persistent disk. To keep data, use a paid instance with
a disk mounted at, for example, `/var/data`, and set `DB_FILE=/var/data/wallet.db`.

**Why not Vercel or other serverless hosts:** they run each request in a short-lived function with a read-only filesystem. This server
needs one long-running process that owns the database file, holds the write lock and keeps live-feed connections open.

| Environment variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `DB_FILE` | `wallet.db` | SQLite database file |
| `WORKERS` | min(4, CPU count) | Server processes. Requests really run in parallel. |
| `ADMIN_TOKEN` | `dev-admin-token` | For `/admin/reconcile` (change it outside development) |
| `DAILY_LIMIT` | `10000000` | Paise a user can send per IST day (₹1,00,000) |
| `PIN_LOCK_MS` | `900000` | How long payments stay locked after 5 wrong PINs |

## API

All amounts are **integers in paise** (₹120.50 = `12050`). Money is never a floating-point number.
Every money-moving call needs `Authorization: Bearer <token>` and an `Idempotency-Key` (a UUID per payment, reused on retry).

| Method & path | Body | Notes |
|---|---|---|
| `POST /auth/signup` | `{ name, handle, pin }` | Returns `{ user, token }` |
| `POST /auth/login` | `{ handle, pin }` | Shares the PIN lockout |
| `POST /auth/logout` | – | Ends this device's session only |
| `GET /me` | – | User, balance, `daily_limit`, `spent_today` |
| `GET /users/resolve?handle=asha` | – | `{ name, handle }`, to confirm before paying |
| `POST /wallet/topup` | `{ amount, note? }` | Money in from the bank |
| `POST /wallet/pay` | `{ to_handle, amount, note?, pin }` | Checks PIN and daily limit |
| `GET /wallet/balance` | – | |
| `GET /wallet/history?limit&before&direction=in\|out` | – | Newest first, with `balance_after` and `refundable` |
| `GET /wallet/statement.csv` | – | Full statement |
| `GET /wallet/events` | – | Server-Sent Events: `ready`, `update`, `signed_out` |
| `POST /requests` | `{ from_handle, amount, note? }` | Ask someone for money |
| `GET /requests` | – | `{ incoming, outgoing }` |
| `POST /requests/:id/pay` | `{ pin }` | Exactly once, even from several devices |
| `POST /requests/:id/decline` · `/cancel` | – | The payer declines, the requester cancels |
| `POST /transactions/:id/refund` | `{ amount, pin, note? }` | Only the receiver; total ≤ the original |
| `GET /admin/reconcile` | header `X-Admin-Token` | `200` if the books balance, `500` with problems listed |

| Status | Meaning |
|---|---|
| `201` | Done. A repeat of the same request returns the same body with `Idempotent-Replayed: true`. |
| `400` | Bad input. Nothing was recorded, so fix it and send again. |
| `401` / `404` | Not signed in / not found |
| `403 WRONG_PIN` | Includes `attempts_left` |
| `409` | `IDEMPOTENCY_KEY_REUSED` for a different request, `HANDLE_TAKEN`, or `REQUEST_NOT_PENDING` |
| `422` | `INSUFFICIENT_FUNDS` or `DAILY_LIMIT_EXCEEDED` (stored under the key: a new attempt needs a new key), `REFUND_EXCEEDS_PAYMENT` |
| `423 PIN_LOCKED` | Includes `locked_until` |
| `503 TRY_AGAIN` | The database was busy. Retry **with the same key**: it is safe. |

## How a payment works ([src/wallet.js](src/wallet.js), `moveMoney`)

All of this happens inside **one database transaction**:

1. **`BEGIN IMMEDIATE`** takes the write lock, so no other payment from any process can interleave.
2. **Look up the idempotency key.** If it was seen with the same request, return the **stored response** and stop.
   If it was seen with a different request, return `409`.
3. **Rules that need the lock:** the daily limit, a request that must still be `PENDING`, and the refund cap.
4. **Debit with one conditional statement**: `UPDATE accounts SET balance = balance - :amount WHERE id = :from AND balance >= :amount`.
   If nothing changed, record a `FAILED` transaction under this key and return `422`.
5. **Credit**, then write the transaction row and **two ledger entries** (−amount / +amount, each with the balance after it).
6. **`COMMIT`**. Any error rolls everything back, so there is never a half-done payment.

The PIN is checked **before** the transaction (scrypt hash, constant-time compare). Wrong PINs are not stored under the key,
so the user can fix the PIN and retry the same payment.

**Database-level safety nets:** `CHECK (balance >= 0)`, `UNIQUE (user_id, idempotency_key)`, `CHECK (amount > 0)`,
`CHECK (from_account <> to_account)`, append-only triggers on `ledger_entries`, and `PRAGMA synchronous = FULL`.

**Reconciliation** reads one consistent snapshot and checks: the ledger sums to 0; each balance equals its ledger entries;
each transaction balances and has 2 entries (failed ones have none); no balance is negative; no payment is over-refunded;
every paid request has a completed payment; and money in wallets equals money received from banks.

## Design

Built with two design skills:
- **ui-ux-pro-max:** a "Trust & Authority" fintech system with IBM Plex Sans, a dark navy scene and a natural blue primary
  (white on `#2563eb` is 5.2:1). It also brought 44px touch targets, visible labels, inline errors next to the field,
  focus rings, skeleton loading, empty states, and SVG icons instead of emoji.
- **glassmorphism:** glass is used only for **chrome and glanceable surfaces**: the top bar, the balance card, dialogs.
  Activity, requests and forms sit on **solid reading planes** or denser **plates**, never glass on glass. That keeps it to
  2–3 live blurs per view. There is a solid fallback for browsers without `backdrop-filter`, and the reduce-transparency,
  reduced-motion, forced-colours and print settings are all handled. The modal scrim is a flat dim, never a blurred viewport.

Files: [public/index.html](public/index.html), [public/styles.css](public/styles.css),
[public/glass.css](public/glass.css) (the material), [public/app.js](public/app.js).
The page runs under a strict Content-Security-Policy (`script-src 'self'`, no inline styles or scripts).

## Tests (Playwright)

`npm test` starts the real server (4 processes, fresh database) and runs three projects:

- **`api`**: the server rules over HTTP, under real concurrency
  - 20 copies of one payment → 1 payment; 10 copies of one top-up → 1 top-up
  - 50 payments at once from ₹100 → exactly 10 succeed, balance ends at 0
  - A↔B payments interleaved → no deadlock; 300 random payments → total unchanged, reconcile passes
  - Weak PINs refused; 5 wrong PINs (also in parallel) → locked, no money moved; a correct PIN resets the counter
  - 5 × ₹30,000 at once under a ₹1,00,000 limit → exactly 3
  - A request paid from 5 devices at once → paid once; decline/cancel permissions
  - Partial refunds in parallel never exceed the original
  - CSV statement neutralises formulas; the ledger can't be edited even in raw SQL
  - Live feed delivers a payment; security headers; no file leaks
- **`desktop`** (1366×900) and **`mobile`** (Pixel 7, touch), with the same UI tests on both
  - Sign-up with weak-PIN error, taken handle, sign out / sign in, wrong-PIN attempts left, keyboard tabs
  - Add money, send money (recipient name shown, wrong PIN, success), checks before the PIN step
  - **Double-click Pay → one payment**
  - **Connection cut after the server took the payment → the app retries with the same key, charged once**
  - Activity filters, CSV download
  - **Two browsers at once:** money arrives live; request → live badge → pay with PIN → both sides update; decline
  - Partial refund from the activity list
  - **Home layout:** greeting → balance card → three tiles in one row → recent activity, tab bar pinned at the bottom, tabs and Back work
  - **axe accessibility scan** (WCAG 2.1 AA) on sign-in, Home, History, Profile and the send dialog
  - **Glass contrast measured on rendered pixels:** the text is hidden, the glass behind it is screenshotted, and every
    pixel's contrast against the text colour is computed (worst 5th percentile ≥ 4.5:1)
  - Reduce transparency (glass becomes solid, remembered), hide balance (first digit only, on every screen, real digits not in the page, remembered), offline banner + reconnect,
    keyboard open/Escape/focus return, no sideways scrolling, touch targets ≥ 44px on mobile

`npm run test:api`, `npm run test:ui` and `npx playwright show-report` are also available.

## Design note: 10 million users, 2,000 payments a second at peak

- **PostgreSQL as the source of truth, the same design.** The append-only double-entry ledger, with balances updated in the same
  transaction, carries over directly. SQLite's single write lock becomes row locks: lock the two accounts with
  `SELECT … FOR UPDATE` **in ascending id order** (so A→B and B→A cannot deadlock), then do the conditional debit.
  2,000 small transactions a second fits one well-tuned primary behind PgBouncer, and stateless API servers scale out behind a load balancer.
- **Shard by account when one primary is not enough.** Partition accounts and the ledger by `account_id`. A payment within one
  shard stays one transaction. A payment across shards becomes a saga keyed by the idempotency key (debit `PENDING` → credit →
  `COMPLETED`, or reverse); reconciliation catches anything stuck.
- **Idempotency, limits and PIN lockouts at scale.** Keys stay in a unique index for 24–48 h and are then archived. Daily spend
  becomes a per-user counter row updated in the same transaction. The PIN-attempt counter moves to Redis with a TTL, with the
  database as the backstop.
- **Hot accounts (big merchants).** A credit can never fail, so merchant credits are batched or spread over N sub-accounts to avoid
  one row lock becoming the bottleneck.
- **Live updates.** Instead of each feed polling the database, committed payments go out through a transactional outbox →
  Kafka → a fan-out service that holds the SSE/WebSocket connections (Redis pub/sub keyed by user). Notifications and fraud scoring hang off the same stream.
- **Money in, and proof at the end of the day.** Bank top-ups stay `PENDING` until the bank's idempotent webhook confirms them.
  A nightly job runs the reconciliation above per shard and matches the settlement account against bank statements, alerting on any difference.

## Choices and trade-offs

- **SQLite instead of Postgres for the working project:** zero setup, with real transactions, constraints and multi-process
  locking. The SQL and the transaction shape map one-to-one to Postgres.
- **The live feed polls the database once a second per open connection.** It is simple and works across worker processes;
  the design note covers the scaled version.
- **Tokens** are random 192-bit values stored only as SHA-256 hashes; PINs use scrypt with a per-user salt.
- **Top-ups always succeed** (there is no real bank).
- Tests run in Chromium (desktop and Pixel 7 emulation). Firefox and Safari were not tested.

## With more time

- Postgres + Docker Compose version and a k6 load test at 2,000 req/s
- Real bank top-up flow (pending → webhook)
- Auto-lock the app after inactivity; device binding; OTP for new devices
- Merchant QR codes; scheduled and recurring payments
- Per-IP rate limiting at the edge
