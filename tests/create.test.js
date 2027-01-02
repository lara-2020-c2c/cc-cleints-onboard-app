import test from 'node:test';
import assert from 'node:assert/strict';
import { createCreator } from '../server/create.js';
import { createHostingerClient } from '../server/hostinger.js';
import { createOnboarding } from '../server/onboarding.js';
import { targets } from '../server/targets.js';
import { memoryStore } from './memory-store.js';

const IP = '192.0.2.1';
const saved = (fields) => ({ id: '1', clientName: 'Sample Admin', mobile: '9000000001', subdomain: 'sample', mainDomain: 'example.com', server: 'one', host: 'sample.example.com', status: 'waiting', savedAt: new Date().toISOString(), ...fields });
const a = (name, content) => ({ name, type: 'A', records: [{ content }] });

function setup({ items = [saved()], zone = [], run, left = 50, ...options } = {}) {
  const store = memoryStore(items);
  const calls = [];
  const log = [];
  const overview = { snapshot: async () => ({ inventory: { servers: [{ name: 'one', state: 'running', ips: [IP] }, { name: 'other', state: 'running', ips: [IP] }] }, billingRows: null }) };
  const onboarding = createOnboarding({ overview, store });
  const creator = createCreator({
    onboarding,
    overview,
    audit: { record: (user, action, details) => log.push(`${action} ${details}`) },
    hostinger: {
      readZone: async () => zone,
      addAddress: async (domain, name, ip) => { calls.push(`dns ${name}.${domain} ${ip}`); zone.push(a(name, ip)); },
    },
    certificates: { usage: async () => ({ left, nextAt: new Date(Date.now() + 90 * 60_000).toISOString() }) },
    targets: { one: { username: 'root', hostKey: 'x', envFile: '/e', webRoot: '/w', port: 1, restart: ['r'] } },
    run: async (server, command, input) => {
      const step = command.split(' ')[2];
      const { clients } = JSON.parse(Buffer.from(/^SETTINGS = '(.+)'$/m.exec(input)[1], 'base64'));
      calls.push(clients.length > 1 ? `${step} ${clients.length}` : step);
      return run ? run(step, clients) : 'DONE\n';
    },
    dnsReady: async () => { calls.push('wait'); },
    siteReady: async () => { calls.push('open'); },
    ...options,
  });
  const create = async (...ids) => (await creator.start(ids.length ? ids : ['1'], { id: 1 }))?.finished;
  return { create, creator, onboarding, calls, log, zone, item: () => store.list()[0], list: store.list };
}

test('a saved client goes through every step in order', async () => {
  const app = setup();
  await app.create();
  assert.deepEqual(app.calls, ['check', `dns sample.example.com ${IP}`, `dns www.sample.example.com ${IP}`, 'wait', 'nginx', 'ssl', 'https', 'clients', 'open']);
  assert.equal(app.item().status, 'created');
  assert.deepEqual(app.log.map((line) => line.split(' ')[0]), ['clients.create_started', 'clients.created']);
  assert.ok(!app.log.join().includes('9000000001'));
  await assert.rejects(app.create(), /already created/);
  await assert.rejects(app.onboarding.remove('1'), /already exist/);
});

test('a failed step says why, and trying again finishes without adding DNS twice', async () => {
  let broken = true;
  const app = setup({ run: (step) => (step === 'ssl' && broken ? 'noise\nPROBLEM: No SSL certificate was issued\n' : 'DONE\n') });
  await app.create();
  assert.equal(app.item().status, 'failed');
  assert.equal(app.item().step, 3);
  assert.equal(app.item().error, 'No SSL certificate was issued');
  await assert.rejects(app.onboarding.remove('1'), /already exist/);
  broken = false;
  await app.create();
  assert.equal(app.item().status, 'created');
  assert.equal(app.calls.filter((call) => call.startsWith('dns')).length, 2);
});

test('DNS records that are not ours are never used or changed', async () => {
  for (const record of [a('sample', IP), a('sample', '198.51.100.9'), { name: 'www.sample', type: 'CNAME', records: [{ content: 'x.example.' }] }]) {
    const app = setup({ zone: [record] });
    await app.create();
    assert.match(app.item().error, /different DNS record/);
    assert.deepEqual(app.calls, ['check']);
    assert.equal((await app.onboarding.remove('1')).id, '1');
  }
});

test('without a possible certificate nothing is started, unless the client already has one', async () => {
  const app = setup({ left: 0 });
  await assert.rejects(app.create(), /No more new SSL certificates are possible for example.com right now/);
  assert.equal(app.item().status, 'waiting');
  assert.deepEqual(app.calls, []);

  const later = setup({ left: 0, zone: [a('sample', IP), a('www.sample', IP)], items: [saved({ status: 'failed', step: 0, dnsStarted: true, hasCertificate: true })] });
  await later.create();
  assert.equal(later.item().status, 'created');
});

test('only servers that are set up, and only one client at a time', async () => {
  const other = setup({ items: [saved({ server: 'other' })] });
  await assert.rejects(other.create(), /not set up for other yet/);
  assert.equal(other.item().status, 'waiting');

  const app = setup({ items: [saved(), saved({ id: '2', host: 'b.example.com' })] });
  const first = await app.creator.start(['1'], {});
  await assert.rejects(app.creator.start(['2'], {}), /Other clients are being created/);
  await assert.rejects(app.onboarding.remove('1'), /being created/);
  await first.finished;
  assert.equal(await app.creator.start(['missing'], {}), null);
});

test('work interrupted by a restart can be tried again', async () => {
  const app = setup({ items: [saved({ status: 'creating', step: 2, dnsStarted: true })] });
  await app.onboarding.recover();
  assert.equal(app.item().status, 'failed');
  assert.match(app.item().error, /restarted/);
});

const many = (count) => Array.from({ length: count }, (_, index) => saved({ id: `${index}`, subdomain: `c${index}`, host: `c${index}.example.com` }));
const idsOf = (items) => items.map((item) => item.id);
const statuses = (app) => app.list().reduce((all, item) => ({ ...all, [item.status]: (all[item.status] ?? 0) + 1 }), {});

test('many clients are created with one single restart, and a failed one does not stop the others', async () => {
  const items = many(45);
  const app = setup({
    items,
    run: (step, clients) => {
      if (step === 'ssl' && clients[0].host === 'c3.example.com') return 'PROBLEM: No SSL certificate was issued\n';
      if (step === 'clients') return 'FAILED c7.example.com: The client app does not answer for this client\nDONE\n';
      return 'DONE\n';
    },
  });
  await app.create(...idsOf(items));
  assert.deepEqual(statuses(app), { created: 43, failed: 2 });
  assert.deepEqual(app.calls.filter((call) => call.startsWith('clients')), ['clients 44']);
  assert.deepEqual(app.calls.filter((call) => call.startsWith('nginx')), ['nginx 20', 'nginx 20', 'nginx 5']);
  assert.match(app.list()[7].error, /does not answer/);
  assert.match(app.log[0], /45 clients on one/);
});

test('only as many clients start as certificates are possible, the others keep waiting', async () => {
  const items = many(12);
  const app = setup({ items, left: 10 });
  const { skipped, finished } = await app.creator.start(idsOf(items), {});
  await finished;
  assert.equal(skipped.length, 2);
  assert.match(skipped[0].reason, /No more new SSL certificates/);
  assert.deepEqual(statuses(app), { created: 10, waiting: 2 });
});

test('stopping finishes the clients that were begun and leaves the others waiting', async () => {
  const items = many(50);
  const app = setup({ items, run: (step) => { if (step === 'nginx') app.creator.stop({}); return 'DONE\n'; } });
  assert.equal(app.creator.stop({}), false);
  await app.create(...idsOf(items));
  assert.deepEqual(statuses(app), { created: 20, waiting: 30 });
});

test('a server that cannot be used is noticed before any DNS record is added', async () => {
  const items = many(30);
  const app = setup({ items, run: () => 'PROBLEM: Nginx already has a problem on this server\n' });
  await app.create(...idsOf(items));
  assert.deepEqual(statuses(app), { failed: 30 });
  assert.deepEqual(app.calls, ['check']);
  assert.equal((await app.onboarding.remove('1')).id, '1');
});

test('when a whole group fails, the next groups are not begun', async () => {
  const items = many(60);
  const app = setup({ items, run: (step) => (step === 'ssl' ? 'PROBLEM: No SSL certificate was issued\n' : 'DONE\n') });
  await app.create(...idsOf(items));
  assert.deepEqual(statuses(app), { failed: 20, waiting: 40 });
  assert.ok(!app.calls.some((call) => call.startsWith('clients')));
});

test('certificates are asked for no faster than one server is allowed to', async () => {
  const items = many(285);
  const waits = [];
  // Time does not pass here, so the waiting is ended by an error.
  const app = setup({ items, left: 500, sleep: async (ms) => { waits.push(ms); throw new Error('enough'); } });
  await app.create(...idsOf(items));
  assert.deepEqual(statuses(app), { created: 280, failed: 5 });
  assert.ok(waits.every((ms) => ms > 0 && ms <= 36_200));
});

test('work in the queue at a restart goes back to waiting', async () => {
  const app = setup({ items: [saved({ status: 'queued' }), saved({ id: '2', host: 'b.example.com', status: 'prepared', step: 4, dnsStarted: true })] });
  await app.onboarding.recover();
  assert.deepEqual(app.list().map((item) => item.status), ['waiting', 'failed']);
});

test('a DNS record refused for being too fast is sent again', async () => {
  let count = 0;
  const client = createHostingerClient({ token: 't', sleep: async () => {}, fetchImpl: async () => { count += 1; return new Response('{}', { status: count === 1 ? 429 : 200 }); } });
  await client.addAddress('example.com', 'sample', IP);
  assert.equal(count, 2);
});

test('adding a DNS record only ever adds, and is not repeated when it fails', async () => {
  const sent = [];
  const client = createHostingerClient({
    token: 't',
    fetchImpl: async (url, options) => { sent.push([options.method, new URL(url).pathname, JSON.parse(options.body)]); return new Response('{}', { status: 500 }); },
  });
  await assert.rejects(client.addAddress('example.com', 'sample', IP), /500/);
  assert.deepEqual(sent, [['POST', '/api/dns/v1/zones/example.com/records', { name: 'sample', type: 'A', content: IP, ttl: 14400 }]]);
});

test('every server in the list is completely described', () => {
  for (const [name, target] of Object.entries(targets)) {
    assert.match(target.hostKey, /^SHA256:[A-Za-z0-9+/]{43}$/, name);
    for (const path of [target.envFile, target.webRoot]) assert.match(path, /^\/var\/www\//, name);
    assert.ok(target.username && Number.isInteger(target.port) && target.restart.length > 1, name);
  }
  // One server's fingerprint copied to another would only show up when it is used.
  assert.equal(new Set(Object.values(targets).map((target) => target.hostKey)).size, Object.keys(targets).length);
});
