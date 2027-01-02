import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../server/db.js';
import { createOnboarding } from '../server/onboarding.js';
import { createStore, moveFileToTable } from '../server/store.js';
import { memoryStore } from './memory-store.js';

const client = (name, fields) => ({ id: name, clientName: 'Sample', mobile: '9000000001', subdomain: name, mainDomain: 'example.com', server: 'one', host: `${name}.example.com`, status: 'created', savedAt: '2026-01-02T03:04:05.000Z', ...fields });

function folder(t) {
  const path = mkdtempSync(join(tmpdir(), 'store-'));
  const open = [];
  t.after(() => { open.forEach((db) => db.close()); rmSync(path, { recursive: true }); });
  return { file: join(path, 'onboarding.json'), openStore: () => { const db = openDatabase(join(path, 'app.db')); open.push(db); return createStore(db); } };
}

test('the JSON file is moved into the table once, complete and in the same order', (t) => {
  const { file, openStore } = folder(t);
  const items = [
    client('b', { batch: 'x', savedBy: 'asha', step: 5, error: null, dnsStarted: true, hasCertificate: true, createdAt: '2026-01-03T00:00:00.000Z' }),
    client('a', { status: 'offline', step: null, hasData: false, removalStarted: false, imported: true, offlineAt: '2026-01-04T00:00:00.000Z' }),
    client('c', { status: 'waiting' }),
  ];
  writeFileSync(file, JSON.stringify(items));
  const store = openStore();
  assert.equal(moveFileToTable(file, store), 3);
  for (const [index, item] of items.entries()) assert.deepEqual({ ...store.list()[index], ...item }, store.list()[index]);
  // Unknown is not the same as "no": without data a name would become free.
  assert.equal('hasData' in store.find('b'), false);
  assert.equal(store.find('a').hasData, false);

  assert.equal(existsSync(file), false);
  assert.deepEqual(JSON.parse(readFileSync(`${file}.moved-to-database`, 'utf8')), items);
  assert.equal(moveFileToTable(file, store), 0);
  assert.equal(openStore().list().length, 3);
});

test('a move that was interrupted is finished without doubles', (t) => {
  const { file, openStore } = folder(t);
  const store = openStore();
  store.add([client('a')]);
  writeFileSync(file, JSON.stringify([client('a'), client('b')]));
  assert.equal(moveFileToTable(file, store), 1);
  assert.deepEqual(store.list().map((item) => item.id), ['a', 'b']);
});

test('a file that cannot be moved completely stops the app, and nothing is changed', (t) => {
  const { file, openStore } = folder(t);
  const store = openStore();
  for (const [content, reason] of [['[{"id":', /Could not read/], ['{}', /holds no list/], [JSON.stringify([client('a'), client('b', { colour: 'red' })]), /no field "colour"/], [JSON.stringify([client('a'), client('b', { host: 'a.example.com' })]), /UNIQUE/]]) {
    writeFileSync(file, content);
    assert.throws(() => moveFileToTable(file, store), reason);
    assert.deepEqual(store.list(), []);
    assert.equal(readFileSync(file, 'utf8'), content);
  }
});

test('the database refuses the same address twice, and a failed change changes nothing', () => {
  const store = memoryStore([client('a'), client('b')]);
  assert.throws(() => store.add([client('c'), client('d', { host: 'a.example.com' })]), /UNIQUE/);
  assert.throws(() => store.change(['a', 'b'], (item) => (item.id === 'a' ? { status: 'offline' } : { status: null })), /NOT NULL/);
  assert.deepEqual(store.list().map((item) => [item.id, item.status]), [['a', 'created'], ['b', 'created']]);
});

test('a database from before the ISE name and received date gets them, and keeps its clients', (t) => {
  const path = mkdtempSync(join(tmpdir(), 'store-'));
  const file = join(path, 'app.db');
  let db = openDatabase(file);
  t.after(() => { db.close(); rmSync(path, { recursive: true }); });
  createStore(db).add([client('a', { verticalName: 'Ravi' })]);
  for (const column of ['ise_name', 'received_date']) {
    db.prepare(`DROP INDEX saved_clients_${column}`).run();
    db.prepare(`ALTER TABLE saved_clients DROP COLUMN ${column}`).run();
  }
  db.close();

  db = openDatabase(file);
  const store = createStore(db);
  assert.deepEqual({ ...store.find('a'), ...client('a', { verticalName: 'Ravi', iseName: null, receivedDate: null }) }, store.find('a'));
  store.add([client('b', { iseName: 'Meena', receivedDate: '2027-01-31' })]);
  assert.equal(store.find('b').receivedDate, '2027-01-31');
  for (const receivedDate of ['31-01-2027', '2027-02-30']) assert.throws(() => store.add([client('c', { receivedDate })]), /CHECK/);
});

test('lookups use an index instead of reading the whole table', () => {
  const db = openDatabase(':memory:');
  for (const [where, index] of [
    ["id = 'x'", /autoindex/], ["host = 'x'", /autoindex/], ["batch = 'x'", /saved_clients_batch/],
    ["status IN ('queued', 'removing')", /saved_clients_status/], ["status IN ('queued', 'removing') AND server = 'one'", /saved_clients_status \(status=\? AND server=\?\)/],
    ["vertical_name = 'x'", /saved_clients_vertical/], ["main_domain = 'x'", /saved_clients_domain/], ["created_at >= 'x'", /saved_clients_created/],
    ["ise_name = 'x'", /saved_clients_ise_name/], ["received_date >= 'x'", /saved_clients_received_date/],
  ]) {
    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT * FROM saved_clients WHERE ${where}`).all().map((row) => row.detail).join();
    assert.match(plan, /^SEARCH/, where);
    assert.match(plan, index, where);
  }
  db.close();
});

test('the vertical name is set for the chosen clients only, and an empty one removes it', async () => {
  const store = memoryStore([client('a'), client('b', { verticalName: 'Ravi' }), client('c')]);
  const onboarding = createOnboarding({ overview: {}, store });
  const { changed } = await onboarding.setDetail({ ids: ['a', 'b', 'missing'], field: 'verticalName', value: '  Ravi   Kumar ' });
  assert.deepEqual(changed.map((item) => item.verticalName), [null, 'Ravi']);
  assert.deepEqual(store.list().map((item) => item.verticalName), ['Ravi Kumar', 'Ravi Kumar', null]);
  assert.equal((await onboarding.setDetail({ ids: ['a'], field: 'verticalName', value: 'Ravi Kumar' })).changed.length, 0);
  await onboarding.setDetail({ ids: ['a'], field: 'verticalName', value: '' });
  assert.equal(store.find('a').verticalName, null);
  assert.equal(store.find('a').status, 'created');
  await assert.rejects(onboarding.setDetail({ ids: ['a'], field: 'verticalName', value: 'x'.repeat(101) }), /100 characters/);
  await assert.rejects(onboarding.setDetail({ ids: ['missing'], field: 'verticalName', value: 'x' }), /not on the saved list/);
});

test('the ISE name and received date can be added, corrected and removed after saving', async () => {
  const store = memoryStore([client('a', { verticalName: 'Ravi' }), client('b', { receivedDate: '2027-01-05' })]);
  const onboarding = createOnboarding({ overview: {}, store });
  const set = (ids, field, value) => onboarding.setDetail({ ids, field, value });
  await set(['a'], 'iseName', ' Meena  S ');
  assert.deepEqual((await set(['a', 'b'], 'receivedDate', '5/1/2027')).changed.map((item) => item.id), ['a']);
  const { verticalName, iseName, receivedDate } = store.find('a');
  assert.deepEqual({ verticalName, iseName, receivedDate }, { verticalName: 'Ravi', iseName: 'Meena S', receivedDate: '2027-01-05' });
  await assert.rejects(set(['a'], 'receivedDate', '31-02-2027'), /real date/);
  await assert.rejects(set(['a'], 'iseName', 'x'.repeat(101)), /100 characters/);
  for (const field of ['status', 'host', 'constructor', undefined]) await assert.rejects(set(['a'], field, 'x'), /cannot be changed/);
  assert.equal(store.find('a').receivedDate, '2027-01-05');
  await set(['a'], 'receivedDate', '');
  assert.equal(store.find('a').receivedDate, null);
});
