import cluster from 'node:cluster';
import os from 'node:os';
import { openDb, migrate } from './db.js';
import { createWallet, DEFAULT_DAILY_LIMIT, DEFAULT_PIN_LOCK_MS } from './wallet.js';
import { createServer } from './server.js';

const PORT = Number(process.env.PORT ?? 3000);
const DB_FILE = process.env.DB_FILE ?? 'wallet.db';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? 'dev-admin-token';
const DAILY_LIMIT = Number(process.env.DAILY_LIMIT ?? DEFAULT_DAILY_LIMIT);
const PIN_LOCK_MS = Number(process.env.PIN_LOCK_MS ?? DEFAULT_PIN_LOCK_MS);
// Several processes on purpose: requests really do run in parallel, so the
// tests prove correctness under true concurrency, not just one event loop.
const WORKERS = Number(process.env.WORKERS ?? Math.min(4, os.availableParallelism()));

if (cluster.isPrimary) {
  // Create the schema once, before any worker opens the database.
  const db = openDb(DB_FILE);
  migrate(db);
  db.close();

  let stopping = false;
  for (let i = 0; i < WORKERS; i++) cluster.fork();
  cluster.on('exit', (worker, code) => {
    if (!stopping) {
      console.error(`worker ${worker.process.pid} exited (${code}), starting a new one`);
      cluster.fork();
    }
  });
  const stop = () => {
    stopping = true;
    for (const w of Object.values(cluster.workers)) w.kill();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  console.log(`Wallet running on http://localhost:${PORT} with ${WORKERS} workers (db: ${DB_FILE})`);
} else {
  const db = openDb(DB_FILE);
  const wallet = createWallet(db, { dailyLimit: DAILY_LIMIT, pinLockMs: PIN_LOCK_MS });
  const server = createServer(wallet, { adminToken: ADMIN_TOKEN, publicDir: new URL('../public/', import.meta.url) });
  server.listen(PORT, () => process.send?.({ ready: true }));
  // If the primary goes away (Ctrl+C, crash, test teardown), don't linger.
  process.on('disconnect', () => process.exit(0));
}
