import path from 'node:path';

export const PORT = 3210;
export const BASE_URL = `http://127.0.0.1:${PORT}`;
export const DB_FILE = path.resolve('.e2e', 'wallet.db');
export const ADMIN_TOKEN = 'e2e-admin-token';
export const PIN = '2580';
