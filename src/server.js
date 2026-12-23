import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import { ApiError } from './wallet.js';

const MAX_BODY_BYTES = 10_000;
const FEED_POLL_MS = 1000;
const FEED_HEARTBEAT_MS = 15_000;

// Only these files are served; nothing else on disk is reachable.
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/glass.css': ['glass.css', 'text/css; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com",
    "img-src 'self' data:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
  ].join('; '),
};

function send(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new ApiError(413, 'BODY_TOO_LARGE', 'Request body is too large');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed;
  } catch {
    throw new ApiError(400, 'INVALID_JSON', 'Body must be a JSON object');
  }
}

function bearerToken(req) {
  const h = req.headers.authorization ?? '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : null;
}

function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

// SQLite "database is busy/locked" after waiting busy_timeout: safe to retry
// with the same Idempotency-Key, so tell the client exactly that.
function isBusy(err) {
  return err && (err.errcode === 5 || err.errcode === 6 || /database is (locked|busy)/i.test(err.message));
}

export function createServer(wallet, { adminToken, publicDir }) {
  const requireUser = (req) => {
    const user = wallet.authenticate(bearerToken(req));
    if (!user) throw new ApiError(401, 'UNAUTHORIZED', 'Please sign in again');
    return user;
  };
  const key = (req) => req.headers['idempotency-key'];
  const money = (res, result) =>
    send(res, result.status, result.body, result.replayed ? { 'Idempotent-Replayed': 'true' } : {});

  // Live feed (Server-Sent Events). Each open feed checks the database once a
  // second, which works across all worker processes with no extra broker.
  function feed(req, res, url) {
    const token = bearerToken(req);
    const user = requireUser(req);
    let cursor = wallet.feedCursor(user);
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const emit = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    emit('ready', { ...wallet.me(user), ...cursor });

    const poll = setInterval(() => {
      try {
        if (!wallet.authenticate(token)) { emit('signed_out', {}); return res.end(); }
        const change = wallet.changesSince(user, cursor.last_entry_id, cursor.requests_stamp);
        if (change.changed) {
          cursor = { last_entry_id: change.last_entry_id, requests_stamp: change.requests_stamp };
          emit('update', change);
        }
      } catch (err) {
        if (!isBusy(err)) console.error(err);
      }
    }, FEED_POLL_MS);
    const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), FEED_HEARTBEAT_MS);
    const stop = () => { clearInterval(poll); clearInterval(heartbeat); };
    req.on('close', stop);
    res.on('close', stop);
  }

  const routes = [
    ['GET', /^\/health$/, (req, res) => send(res, 200, { ok: true, pid: process.pid })],

    ['POST', /^\/auth\/signup$/, async (req, res) => send(res, 201, wallet.signup(await readJson(req)))],
    ['POST', /^\/auth\/login$/, async (req, res) => send(res, 200, wallet.login(await readJson(req)))],
    ['POST', /^\/auth\/logout$/, (req, res) => { wallet.logout(bearerToken(req)); send(res, 200, { ok: true }); }],

    ['GET', /^\/me$/, (req, res) => send(res, 200, wallet.me(requireUser(req)))],
    ['GET', /^\/users\/resolve$/, (req, res, url) => {
      requireUser(req);
      send(res, 200, { user: wallet.resolveHandle(url.searchParams.get('handle')) });
    }],

    ['POST', /^\/wallet\/topup$/, async (req, res) => {
      const user = requireUser(req);
      money(res, wallet.topUp(user, await readJson(req), key(req)));
    }],
    ['POST', /^\/wallet\/pay$/, async (req, res) => {
      const user = requireUser(req);
      money(res, wallet.pay(user, await readJson(req), key(req)));
    }],
    ['GET', /^\/wallet\/balance$/, (req, res) => send(res, 200, wallet.getBalance(requireUser(req)))],
    ['GET', /^\/wallet\/history$/, (req, res, url) => {
      const user = requireUser(req);
      const p = url.searchParams;
      send(res, 200, wallet.getHistory(user, {
        limit: p.get('limit') ?? undefined, before: p.get('before'),
        direction: p.get('direction'), from: p.get('from'), to: p.get('to'),
      }));
    }],
    ['GET', /^\/wallet\/statement\.csv$/, (req, res, url) => {
      const user = requireUser(req);
      const csv = wallet.statementCsv(user, { from: url.searchParams.get('from'), to: url.searchParams.get('to') });
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="statement-${user.handle}.csv"`,
        'Cache-Control': 'no-store',
      });
      res.end('\uFEFF' + csv); // BOM so Excel reads ₹ and names correctly
    }],
    ['GET', /^\/wallet\/events$/, feed],

    ['POST', /^\/transactions\/([\w-]+)\/refund$/, async (req, res, url, [, id]) => {
      const user = requireUser(req);
      money(res, wallet.refund(user, id, await readJson(req), key(req)));
    }],

    ['GET', /^\/requests$/, (req, res) => send(res, 200, wallet.listRequests(requireUser(req)))],
    ['POST', /^\/requests$/, async (req, res) => {
      const user = requireUser(req);
      const r = wallet.createRequest(user, await readJson(req), key(req));
      send(res, r.status, r.body, r.replayed ? { 'Idempotent-Replayed': 'true' } : {});
    }],
    ['POST', /^\/requests\/([\w-]+)\/pay$/, async (req, res, url, [, id]) => {
      const user = requireUser(req);
      money(res, wallet.payRequest(user, id, await readJson(req), key(req)));
    }],
    ['POST', /^\/requests\/([\w-]+)\/decline$/, (req, res, url, [, id]) =>
      send(res, 200, wallet.declineRequest(requireUser(req), id))],
    ['POST', /^\/requests\/([\w-]+)\/cancel$/, (req, res, url, [, id]) =>
      send(res, 200, wallet.cancelRequest(requireUser(req), id))],

    ['GET', /^\/admin\/reconcile$/, (req, res) => {
      if (!safeEqual(req.headers['x-admin-token'] ?? '', adminToken)) {
        throw new ApiError(401, 'UNAUTHORIZED', 'Send X-Admin-Token');
      }
      const report = wallet.reconcile();
      send(res, report.ok ? 200 : 500, report);
    }],
  ];

  async function serveStatic(res, pathname) {
    const [file, type] = STATIC[pathname];
    const body = await readFile(new URL(file, publicDir));
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': type, 'Cache-Control': 'no-cache' });
    res.end(body);
  }

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (req.method === 'GET' && STATIC[url.pathname]) return await serveStatic(res, url.pathname);
      for (const [method, pattern, handler] of routes) {
        const match = req.method === method && url.pathname.match(pattern);
        if (match) return await handler(req, res, url, match);
      }
      throw new ApiError(404, 'NOT_FOUND', `No route for ${req.method} ${url.pathname}`);
    } catch (err) {
      if (res.headersSent) return res.end();
      if (err instanceof ApiError) {
        send(res, err.status, { error: { code: err.code, message: err.message, ...err.details } });
      } else if (isBusy(err)) {
        send(res, 503, { error: { code: 'TRY_AGAIN', message: 'Busy, retry with the same Idempotency-Key' } },
          { 'Retry-After': '1' });
      } else {
        console.error(err);
        send(res, 500, { error: { code: 'INTERNAL', message: 'Something went wrong' } });
      }
    }
  });
}
