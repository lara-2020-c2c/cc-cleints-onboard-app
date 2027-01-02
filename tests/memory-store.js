import { openDatabase } from '../server/db.js';
import { createStore } from '../server/store.js';

/** The real table in memory, filled with these clients. */
export function memoryStore(items = []) {
  const store = createStore(openDatabase(':memory:'));
  store.add(items.map((item) => ({ subdomain: '', mainDomain: 'example.com', server: 'one', savedAt: '2026-01-01T00:00:00.000Z', ...item })));
  return store;
}
