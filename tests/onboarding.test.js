import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSheet } from 'read-excel-file/universal-single-thread';
import writeExcelFile from 'write-excel-file/universal-single-thread';
import { checkRows, createOnboarding, splitRows } from '../server/onboarding.js';
import { buildInventory } from '../server/inventory.js';
import { createOverview } from '../server/overview.js';
import { createStore } from '../server/store.js';
import { rowsFromSheet, templateCells, templateColumns } from '../web/src/sheet.js';

const inventory = buildInventory({
  vms: [
    { id: 1, hostname: 'one.clients', state: 'running', ipv4: [{ address: '192.0.2.1' }] },
    { id: 2, hostname: 'down.clients', state: 'running', ipv4: [{ address: '192.0.2.2' }] },
    { id: 3, hostname: 'mail.server', state: 'running', ipv4: [{ address: '192.0.2.3' }] },
  ],
  subscriptions: [],
  portfolio: [{ domain: 'example.com', status: 'active' }],
  zones: {
    'example.com': {
      records: [
        { name: 'taken', type: 'A', records: [{ content: '192.0.2.1' }] },
        { name: 'taken1', type: 'A', records: [{ content: '192.0.2.1' }] },
        { name: 'www.onlywww', type: 'A', records: [{ content: '192.0.2.1' }] },
        { name: 'textonly', type: 'TXT', records: [{ content: 'x' }] },
      ],
    },
  },
});
const probe = async (ip) => ip !== '192.0.2.2';
const row = (fields) => ({ clientName: 'Test Client', mobile: '9000000001', subdomain: 'fresh', mainDomain: 'example.com', server: 'one.clients', ...fields });
const check = (rows, context = {}) => checkRows({ rows }, { inventory, billingRows: new Map(), saved: [], probe, ...context });

test('a good row passes, and numbers and full addresses are tidied', async () => {
  const result = await check([row({ mobile: '+91 90000 00001', subdomain: 'https://www.Fresh.example.com/' })]);
  assert.equal(result.ready, true);
  assert.equal(result.rows[0].mobile, '9000000001');
  assert.equal(result.rows[0].host, 'fresh.example.com');
});

test('a taken name asks for a new one and only suggests free names', async () => {
  const result = await check([row({ subdomain: 'taken' }), row({ subdomain: 'takenapp' })]);
  assert.match(result.rows[0].errors.subdomain, /already has a website.*Enter a new name or add something/);
  assert.deepEqual(result.rows[0].suggestions, ['takenonline', 'taken2', 'taken3']);
  assert.equal((await check([row({ subdomain: result.rows[0].suggestions[0] })])).ready, true);
});

test('any DNS record, saved client, earlier client or repeat counts as taken', async () => {
  const problem = async (rows, context) => (await check(rows, context)).rows.at(-1).errors.subdomain;
  assert.ok(await problem([row({ subdomain: 'onlywww' })]));
  assert.ok(await problem([row({ subdomain: 'textonly' })]));
  assert.match(await problem([row()], { saved: [{ host: 'fresh.example.com', savedAt: new Date() }] }), /saved list/);
  assert.match(await problem([row()], { billingRows: new Map([['fresh.example.com', {}]]) }), /earlier client/);
  assert.match(await problem([row(), row()]), /twice/);
});

test('two rows with the same taken name get different suggestions', async () => {
  const { rows } = await check([row({ subdomain: 'taken' }), row({ subdomain: 'taken' })]);
  assert.equal(rows[0].suggestions.filter((name) => rows[1].suggestions.includes(name)).length, 0);
});

test('bad details and unusable servers are rejected', async () => {
  const errors = async (fields) => (await check([row(fields)])).rows[0].errors;
  assert.ok((await errors({ clientName: 'A;b=c' })).clientName);
  assert.ok((await errors({ mobile: '12345' })).mobile);
  assert.ok((await errors({ subdomain: 'two words' })).subdomain);
  assert.ok((await errors({ subdomain: 'admin' })).subdomain);
  assert.ok((await errors({ mainDomain: 'other.com' })).mainDomain);
  assert.match((await errors({ server: 'down.clients' })).server, /not answering/);
  assert.match((await errors({ server: 'mail.server' })).server, /not a client server/);
});

test('more clients than possible certificates gives a warning that counts waiting ones', async () => {
  const many = (count) => Array.from({ length: count }, (_, index) => row({ subdomain: `client-${index}` }));
  const context = {
    certificates: [{ domain: 'example.com', left: 10 }],
    saved: [{ host: 'w.example.com', mainDomain: 'example.com', status: 'waiting' }, { host: 'c.example.com', mainDomain: 'example.com', status: 'created' }],
  };
  assert.equal((await check(many(9), context)).warnings.length, 0);
  const { warnings, ready } = await check(many(12), context);
  assert.match(warnings[0], /10 new SSL certificates are possible now, but 13 are needed \(12 in this list, 1 already saved\).*for 3 of them/);
  assert.equal(ready, true);
});

const domain = (name, room) => ({ domain: name, room });
const server = (name, subdomains) => ({ name, subdomains });
const upload = (count) => Array.from({ length: count }, (_, index) => row({ subdomain: `new-${index}`, mainDomain: '', server: '' }));
const spread = (rows) => rows.reduce((all, item) => ({ ...all, [`${item.mainDomain}/${item.server}`]: (all[`${item.mainDomain}/${item.server}`] ?? 0) + 1 }), {});
const nothingTaken = () => null;

test('1,000 clients fill one main domain after the other and are shared between the servers', () => {
  const domains = Array.from({ length: 21 }, (_, index) => domain(`d${index}.com`, 50));
  const rows = splitRows(upload(1000), { domains, servers: [server('one', 0), server('two', 0)], whyTaken: nothingTaken });
  assert.ok(Object.values(spread(rows)).every((count) => count === 50));
  assert.equal(new Set(rows.map((item) => item.mainDomain)).size, 20);
  assert.equal(rows.filter((item) => item.server === 'one').length, 500);
  assert.deepEqual([rows[49].mainDomain, rows[50].mainDomain], ['d0.com', 'd1.com']);
});

test('the split starts with the emptier server, and clients without room stay unplaced', () => {
  const rows = splitRows(upload(8), { domains: [domain('a.com', 5), domain('full.com', 0), domain('b.com', 2)], servers: [server('Busy', 100), server('quiet', 3)], whyTaken: nothingTaken });
  assert.deepEqual(spread(rows), { 'a.com/quiet': 5, 'b.com/quiet': 2, '/': 1 });
});

test('a name taken on one main domain goes to the next, and choices in the file are kept', () => {
  const place = (subdomain, mainDomain = '', name = '') => row({ subdomain, mainDomain, server: name });
  const rows = splitRows(
    [place('x'), place('y', 'a.com', 'two'), place('y'), place('z')],
    { domains: [domain('a.com', 2), domain('b.com', 9)], servers: [server('one', 0)], whyTaken: (name, on) => (name === 'x' && on === 'a.com' ? 'taken' : null) },
  );
  assert.deepEqual(rows.map((item) => `${item.mainDomain} ${item.server}`), ['b.com one', 'a.com two', 'b.com one', 'a.com one']);
});

test('splitting leaves out silent servers and counts clients that already wait for a certificate', async () => {
  const stored = [
    { id: 'w', host: 'w.example.com', mainDomain: 'example.com', status: 'waiting' },
    { id: 'h', host: 'h.example.com', mainDomain: 'example.com', status: 'failed', hasCertificate: true },
  ];
  const onboarding = createOnboarding({
    overview: { snapshot: async () => ({ inventory, billingRows: null }) },
    store: { list: () => stored },
    certificates: { usage: async (name) => ({ domain: name, left: 4 }) },
    probe,
    canCreate: (name) => name.endsWith('.clients'),
  });
  const result = await onboarding.split({ rows: upload(5), domains: ['example.com'], servers: ['one.clients', 'down.clients'] });
  assert.deepEqual(spread(result.rows), { 'example.com/one.clients': 3, '/': 2 });
  assert.match(result.warnings[0], /2 of 5 clients do not fit/);
  assert.match(result.warnings[1], /down.clients not used/);
  await assert.rejects(onboarding.split({ rows: upload(1), domains: [], servers: ['one.clients'] }), /at least one main domain/);
  await assert.rejects(onboarding.split({ rows: upload(1), domains: ['example.com'], servers: ['down.clients'] }), /not answering/);
  await assert.rejects(onboarding.split({ rows: upload(1), domains: ['example.com'], servers: ['mail.server'] }), /has our SSH key/);
});

test('addresses that only differ in their dots are not both accepted', async () => {
  // The client app would treat them as the same client.
  const result = await check([row({ subdomain: 'fresh' })], { saved: [{ host: 'fre.shexample.com' }] });
  assert.match(result.rows[0].errors.subdomain, /too similar/);
});

test('clients saved from one upload share a batch', async () => {
  let list = [];
  const onboarding = createOnboarding({ overview: { snapshot: async () => ({ inventory, billingRows: null }) }, probe, store: { list: () => list, save: async (next) => { list = next; } } });
  const first = await onboarding.confirm({ rows: [row()] }, { username: 'asha' });
  await onboarding.confirm({ rows: [row({ subdomain: 'second' })], batch: first.batch });
  await onboarding.confirm({ rows: [row({ subdomain: 'third' })], batch: 'made-up' });
  assert.equal(list[0].savedBy, 'asha');
  assert.equal(list[1].batch, list[0].batch);
  assert.notEqual(list[2].batch, list[0].batch);
  assert.notEqual(list[2].batch, 'made-up');
});

test('saving re-reads Hostinger, survives a restart and cannot double-book a name', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'onboard-'));
  t.after(() => rmSync(folder, { recursive: true }));
  const file = join(folder, 'list.json');
  const forced = [];
  const overview = { snapshot: async (options) => { forced.push(options.freshDomains); return { inventory, billingRows: null }; } };
  const onboarding = createOnboarding({ overview, store: createStore(file), probe });

  const results = await Promise.all([onboarding.confirm({ rows: [row()] }), onboarding.confirm({ rows: [row()] })]);
  assert.deepEqual(results.map((result) => result.saved), [true, false]);
  assert.deepEqual(forced, [['example.com'], ['example.com']]);

  const reopened = createStore(file).list();
  assert.equal(reopened.length, 1);
  assert.equal((await onboarding.remove(reopened[0].id)).host, 'fresh.example.com');
  assert.equal(await onboarding.remove('unknown'), undefined);
  assert.equal((await onboarding.confirm({ rows: [row()] })).saved, true);
});

test('a name taken in Hostinger after the first read is caught when saving', async () => {
  let records = [];
  let fullReads = 0;
  const overview = createOverview({
    hostinger: {
      readAccount: async () => {
        fullReads += 1;
        return {
          vms: [{ id: 1, hostname: 'one.clients', state: 'running', ipv4: [{ address: '192.0.2.1' }] }],
          subscriptions: [],
          portfolio: [{ domain: 'example.com', status: 'active' }],
          zones: { 'example.com': { records: [] } },
        };
      },
      readZone: async () => records,
    },
  });
  const onboarding = createOnboarding({ overview, probe, store: { list: () => [], save: async () => assert.fail('must not save') } });
  assert.equal((await onboarding.check({ rows: [row()] })).ready, true);
  records = [{ name: 'fresh', type: 'A', records: [{ content: '192.0.2.1' }] }];
  const result = await onboarding.confirm({ rows: [row()] });
  assert.equal(result.saved, false);
  assert.match(result.rows[0].errors.subdomain, /already has a website/);
  assert.equal(fullReads, 1);
});

test('a real Excel file is read by its headings, and the template has the right ones', async () => {
  const text = (value) => ({ value, type: String });
  const cells = [
    ['Sub Domain', 'Client Name', 'WhatsApp Number'].map(text),
    [text('sunrise'), text('Sunrise School'), { value: 9000000001, type: Number }],
  ];
  const buffer = await writeExcelFile(cells).toArrayBuffer();
  assert.deepEqual(rowsFromSheet(await readSheet(buffer)), [
    { clientName: 'Sunrise School', mobile: '9000000001', subdomain: 'sunrise', mainDomain: '', server: '' },
  ]);

  const template = await readSheet(await writeExcelFile(templateCells(), { columns: templateColumns() }).toArrayBuffer());
  assert.deepEqual(template, [['Client name', 'WhatsApp number', 'Subdomain name']]);
  assert.throws(() => rowsFromSheet(template), /no clients/);
  assert.throws(() => rowsFromSheet([['Client name'], ['x']]), /WhatsApp number, Subdomain name/);
});
