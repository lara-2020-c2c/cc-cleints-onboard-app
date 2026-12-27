import test from 'node:test';
import assert from 'node:assert/strict';
import { createCreator } from '../server/create.js';
import { createHostingerClient } from '../server/hostinger.js';
import { createOffline } from '../server/offline.js';
import { checkRows, createOnboarding } from '../server/onboarding.js';

const IP = '192.0.2.1';
const a = (name, content = IP) => ({ name, type: 'A', records: [{ content }] });
const client = (name, fields) => ({ id: name, clientName: 'Sample', mobile: '9000000001', subdomain: name, mainDomain: 'example.com', server: 'one', host: `${name}.example.com`, status: 'created', step: 5, dnsStarted: true, hasCertificate: true, ...fields });
const zoneOf = (items) => items.flatMap((item) => [a(item.subdomain), a(`www.${item.subdomain}`)]);

function setup({ items = [client('sample')], zone = zoneOf(items), run, siteOpens = async () => false } = {}) {
  let list = items;
  const calls = [];
  const log = [];
  const overview = { snapshot: async () => ({ inventory: { servers: [{ name: 'one', state: 'running', ips: [IP] }] }, billingRows: null }) };
  const onboarding = createOnboarding({ overview, store: { list: () => list, save: async (next) => { list = next; } } });
  const shared = {
    onboarding,
    overview,
    audit: { record: (user, action, details) => log.push(`${action} ${details}`) },
    hostinger: {
      readZone: async () => [...zone],
      addAddress: async (domain, name, ip) => { calls.push(`add ${name}`); zone.push(a(name, ip)); },
      removeAddress: async (domain, name, ip) => { calls.push(`remove ${name} ${ip}`); zone.splice(zone.findIndex((set) => set.name === name), 1); },
    },
    targets: { one: { username: 'root', hostKey: 'x' } },
    run: async (server, command) => { const step = command.split(' ')[2]; calls.push(step); return run ? run(step) : 'DONE\n'; },
  };
  const offline = createOffline({ ...shared, siteOpens });
  const creator = createCreator({ ...shared, certificates: { usage: async () => ({ left: 0 }) }, dnsReady: async () => {}, siteReady: async () => {} });
  const take = async (...ids) => (await offline.start(ids.length ? ids : ['sample'], {}))?.finished;
  return { take, offline, creator, onboarding, calls, log, zone, item: (id = 'sample') => list.find((entry) => entry.id === id), list: () => list };
}

test('the server comes first, then exactly the two DNS records, and nothing is restarted', async () => {
  const items = [client('sample'), client('other')];
  const app = setup({ items });
  await app.take();
  assert.deepEqual(app.calls, ['offline', `remove sample ${IP}`, `remove www.sample ${IP}`]);
  assert.equal(app.item().status, 'offline');
  assert.equal(app.item('other').status, 'created');
  assert.deepEqual(app.zone, zoneOf([items[1]]));
  assert.deepEqual(app.log.map((line) => line.split(' ')[0]), ['clients.offline_started', 'clients.taken_offline']);
});

test('a client with DNS records that are not ours is not touched at all', async () => {
  for (const zone of [
    [a('sample', '198.51.100.9'), a('www.sample')],
    [a('sample'), a('www.sample'), { name: 'sample', type: 'TXT', records: [{ content: 'x' }] }],
    [{ name: 'sample', type: 'A', records: [{ content: IP }, { content: '198.51.100.9' }] }],
  ]) {
    const app = setup({ zone });
    await app.take();
    assert.equal(app.item().status, 'remove_failed');
    assert.match(app.item().error, /other DNS records/);
    assert.deepEqual(app.calls, []);
  }
});

test('when the server step fails, DNS stays, and trying again finishes the work', async () => {
  let broken = true;
  const app = setup({ run: () => (broken ? 'FAILED sample.example.com: Its SSL certificate could not be deleted\nDONE\n' : 'DONE\n') });
  await app.take();
  assert.equal(app.item().status, 'remove_failed');
  assert.match(app.item().error, /could not be deleted/);
  assert.equal(app.zone.length, 2);
  await assert.rejects(app.creator.start(['sample'], {}), /Finish taking this client offline/);
  broken = false;
  await app.take();
  assert.equal(app.item().status, 'offline');
  assert.equal(app.zone.length, 0);
});

test('it is only called offline when the website and its records are really gone', async () => {
  const app = setup({ siteOpens: async () => true });
  await app.take();
  assert.equal(app.item().status, 'remove_failed');
  assert.match(app.item().error, /still opens/);
});

test('an offline client keeps its name, cannot be dropped from the list, and can come back', async () => {
  const app = setup();
  await app.take();
  await assert.rejects(app.onboarding.remove('sample'), /data of this client still exists/);
  await assert.rejects(app.take(), /no website to take offline/);

  const inventory = { servers: [], domains: [{ domain: 'example.com', status: 'active' }], sites: [], namesByDomain: new Map() };
  const { rows } = await checkRows({ rows: [{ clientName: 'New', mobile: '9000000002', subdomain: 'sample', mainDomain: 'example.com', server: 'one' }] }, { inventory, billingRows: null, saved: app.list(), probe: async () => true });
  assert.match(rows[0].errors.subdomain, /taken offline, and its data still exists/);

  // Also without room for new certificates: it is the same certificate again.
  await (await app.creator.start(['sample'], {})).finished;
  assert.equal(app.item().status, 'created');
  assert.equal(app.item().offlineAt, null);
  assert.deepEqual(app.zone.map((set) => set.name), ['sample', 'www.sample']);
  await app.take();
  assert.equal(app.item().status, 'offline');
});

test('waiting clients are refused, unfinished ones can be cleaned up', async () => {
  const items = [client('new', { status: 'waiting', dnsStarted: undefined }), client('half', { status: 'failed', step: 3 })];
  const app = setup({ items });
  const { skipped, finished } = await app.offline.start(['new', 'half'], {});
  await finished;
  assert.deepEqual(skipped.map((item) => item.host), ['new.example.com']);
  assert.equal(app.item('half').status, 'offline');
  assert.equal(app.item('new').status, 'waiting');
  assert.equal(await app.offline.start(['missing'], {}), null);
});

test('creating and taking offline never run together', async () => {
  const app = setup({ items: [client('sample'), client('new', { status: 'waiting' })] });
  const { finished } = await app.offline.start(['sample'], {});
  await assert.rejects(app.creator.start(['new'], {}), /being created or taken offline/);
  assert.equal(app.creator.stop({}), false);
  await finished;
});

test('when a whole group fails, the next clients stay as they were', async () => {
  const items = Array.from({ length: 30 }, (_, index) => client(`c${index}`));
  const app = setup({ items, run: () => 'PROBLEM: Nginx already has a problem on this server\n' });
  await app.take(...items.map((item) => item.id));
  assert.equal(app.list().filter((item) => item.status === 'remove_failed').length, 20);
  assert.equal(app.list().filter((item) => item.status === 'created').length, 10);
});

test('after a restart of the app, untouched clients are as before and begun ones can be tried again', async () => {
  const app = setup({ items: [client('sample', { status: 'removing', before: 'created' }), client('begun', { status: 'removing', before: 'created', removalStarted: true, step: 1 }), client('back', { status: 'queued', dnsStarted: false, offlineAt: 'x' })] });
  await app.onboarding.recover();
  assert.deepEqual(app.list().map((item) => item.status), ['created', 'remove_failed', 'offline']);
});

test('Hostinger is always told the exact address to remove', async () => {
  const sent = [];
  let status = 200;
  const api = createHostingerClient({ token: 't', fetchImpl: async (url, options) => { sent.push([options.method, new URL(url).pathname, JSON.parse(options.body)]); return new Response('{}', { status }); } });
  await api.removeAddress('example.com', 'www.sample', IP);
  assert.deepEqual(sent, [['DELETE', '/api/dns/v1/zones/example.com', { filters: [{ name: 'www.sample', type: 'A', content: IP }] }]]);
  for (const [name, ip] of [['', IP], ['@', IP], ['sample', '']]) await assert.rejects(api.removeAddress('example.com', name, ip), /required/);
  assert.equal(sent.length, 1);
  status = 404;
  await api.removeAddress('example.com', 'sample', IP);
  status = 409;
  await assert.rejects(api.removeAddress('example.com', 'sample', IP), /409/);
});
