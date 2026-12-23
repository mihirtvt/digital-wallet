// Starts the real wallet (4 worker processes) on a fresh database for the test run.
import cluster from 'node:cluster';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';

if (cluster.isPrimary) {
  const file = process.env.DB_FILE;
  mkdirSync(dirname(file), { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) rmSync(file + suffix, { force: true });
}

await import('../../src/index.js');
