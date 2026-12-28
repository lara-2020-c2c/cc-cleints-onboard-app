import test from 'node:test';
import assert from 'node:assert/strict';
import { clientStatus, toHost } from '../server/billing.js';
import { createHostingerClient } from '../server/hostinger.js';
import { buildInventory } from '../server/inventory.js';
import { createOverview } from '../server/overview.js';

const NOW = new Date('2026-06-15T12:00:00Z');
const daysFromNow = (days) => new Date(NOW.getTime() + days * 86_400_000);
const sub = (fields) => ({ id: 1, status: 'active', ends_at: null, grace_ends_at: null, ...fields });

test('subscription moves through 7 extra days, 2 download days, then past removal', () => {
  const state = (days) => clientStatus({ subscriptions: [sub({ status: 'expired', ends_at: daysFromNow(days) })] }, NOW).state;
  assert.equal(clientStatus({ subscriptions: [sub({ ends_at: daysFromNow(1) })] }, NOW).state, 'subscribed');
  assert.equal(state(-6), 'extra_days');
  assert.equal(state(-8), 'download_only');
  assert.equal(state(-10), 'past_removal_date');
});

test('trial gets only the 2 download days', () => {
  const state = (days) => clientStatus({ trials: [{ trial_ends_at: daysFromNow(days) }] }, NOW).state;
  assert.equal(state(1), 'trial');
  assert.equal(state(-1), 'download_only');
  assert.equal(state(-3), 'past_removal_date');
});

test('a paying client with an old finished trial is never marked for removal', () => {
  const result = clientStatus({
    subscriptions: [sub({ ends_at: daysFromNow(100) })],
    trials: [{ trial_ends_at: daysFromNow(-200) }],
  }, NOW);
  assert.equal(result.state, 'subscribed');
});

test('missing, pending and cancelled records give no removal date', () => {
  assert.deepEqual(clientStatus(undefined, NOW), { state: 'no_record', endsAt: null, removeOn: null });
  assert.equal(clientStatus({ subscriptions: [sub({ status: 'pending' })] }, NOW).state, 'no_record');
  const cancelled = clientStatus({ subscriptions: [sub({ status: 'cancelled', ends_at: daysFromNow(-50) })] }, NOW);
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.removeOn, null);
});

test('billing addresses match DNS names', () => {
  assert.equal(toHost('https://www.ABC.example.com/'), 'abc.example.com');
  assert.equal(toHost('abc.example.com:443'), 'abc.example.com');
});

const a = (name, content) => ({ name, type: 'A', records: [{ content, is_disabled: false }] });
const account = {
  vms: [{ id: 7, hostname: 'one', state: 'running', subscription_id: 's', ipv4: [{ address: '192.0.2.1' }], memory: 4096, disk: 51200, cpus: 1 }],
  subscriptions: [{ id: 's', is_auto_renewed: true, expires_at: '2027-01-01T00:00:00Z' }],
  portfolio: [{ domain: 'example.com', status: 'active', expires_at: null }, { domain: 'broken.example', status: 'active' }],
  zones: {
    'example.com': {
      records: [
        a('@', '192.0.2.1'), { name: 'www', type: 'CNAME', records: [{ content: 'example.com.' }] },
        a('abc', '192.0.2.1'), a('www.abc', '192.0.2.1'),
        a('solo', '198.51.100.9'), a('mail', '192.0.2.1'),
        { name: 'off', type: 'A', records: [{ content: '192.0.2.1', is_disabled: true }] },
        { name: 'x._domainkey', type: 'CNAME', records: [{ content: 'example.com.' }] },
      ],
    },
    'broken.example': { records: [], error: 'Hostinger returned an error (404).' },
  },
};

test('DNS becomes one row per website, matched to servers by IP', () => {
  const { sites, servers, domains } = buildInventory(account);
  assert.deepEqual(sites.map((site) => site.host), ['abc.example.com', 'example.com', 'solo.example.com']);
  assert.deepEqual(sites[0].warnings, []);
  assert.deepEqual(sites[1].warnings, []);
  assert.equal(sites[2].serverName, null);
  assert.deepEqual(sites[2].warnings, ['The www address is missing']);
  assert.equal(servers[0].subdomains, 1);
  assert.equal(servers[0].mainDomains, 1);
  assert.match(domains[0].dnsError, /404/);
});

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });

test('Hostinger client only sends GET, retries a rate limit and survives one bad zone', async () => {
  const calls = [];
  const waits = [];
  let limited = false;
  const client = createHostingerClient({
    token: 'test',
    sleep: async (ms) => waits.push(ms),
    fetchImpl: async (url, options) => {
      const { pathname } = new URL(url);
      calls.push(options.method);
      if (pathname.endsWith('/virtual-machines') && !limited) {
        limited = true;
        return json({}, 429, { 'retry-after': '3' });
      }
      if (pathname.endsWith('/portfolio')) return json([{ domain: 'ok.example' }, { domain: 'bad.example' }, { domain: null }]);
      if (pathname.endsWith('/bad.example')) return json({}, 404);
      return json([]);
    },
  });
  const result = await client.readAccount();
  assert.ok(calls.every((method) => method === 'GET'));
  assert.ok(waits[0] > 2000);
  assert.deepEqual(Object.keys(result.zones).sort(), ['bad.example', 'ok.example']);
  assert.match(result.zones['bad.example'].error, /404/);
});

test('when Hostinger blocks this address, nothing more is sent and old data stays', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-28T18:36:00Z') });
  let blocked = false;
  let sent = 0;
  const client = createHostingerClient({
    token: 'test',
    sleep: async () => assert.fail('must not wait'),
    fetchImpl: async (url) => {
      sent += 1;
      if (blocked && url.includes('/zones/')) return json({}, 429, { 'retry-after': '3390' });
      return json(url.endsWith('/portfolio') ? Array.from({ length: 30 }, (_, index) => ({ domain: `d${index}.example` })) : []);
    },
  });
  const overview = createOverview({ hostinger: client, readBilling: null });
  assert.equal((await overview.read()).domains.length, 30);

  blocked = true;
  sent = 0;
  const data = await overview.read({ force: true });
  assert.equal(data.hostinger.status, 'stale');
  assert.match(data.hostinger.message, /blocking requests.*after 1:03.am \(India time\)/i);
  assert.ok(data.domains.every((item) => item.dnsError === null));
  // Three account requests, and at most one for each of the three workers.
  assert.ok(sent <= 6, String(sent));

  sent = 0;
  await assert.rejects(client.readZone('d1.example'), /blocking requests/);
  await assert.rejects(client.addAddress('d1.example', 'abc', '192.0.2.1'), /blocking requests/);
  assert.equal(sent, 0);

  blocked = false;
  t.mock.timers.tick(3391 * 1000);
  await client.readZone('d1.example');
  assert.equal(sent, 1);
});

test('billing failure hides statuses instead of guessing', async () => {
  const overview = createOverview({
    hostinger: { readAccount: async () => account },
    readBilling: async () => { throw new Error('down'); },
  });
  const data = await overview.read();
  assert.equal(data.billing.status, 'error');
  assert.ok(data.sites.every((site) => site.billing === null));
});

test('domain details show name servers and every DNS value, but no contact details', async () => {
  const asked = [];
  const client = createHostingerClient({
    token: 'test',
    fetchImpl: async (url) => {
      const { pathname } = new URL(url);
      asked.push(pathname);
      if (pathname.includes('/zones/')) return json(account.zones['example.com'].records);
      return json({ domain: 'example.com', name_servers: { ns1: 'A.dns-parking.com', ns2: 'b.dns-parking.com', ns3: null }, domain_contacts: { owner: 'private person' } });
    },
  });
  const overview = createOverview({ hostinger: { ...client, readAccount: async () => account }, readBilling: null });
  const details = await overview.domainDetails('example.com');
  assert.deepEqual(details.nameServers, ['a.dns-parking.com', 'b.dns-parking.com']);
  assert.equal(details.usesHostingerDns, true);
  assert.equal(details.records.length, 8);
  assert.equal(details.records.find((record) => record.host === 'abc.example.com').serverName, 'one');
  assert.equal(details.records.find((record) => record.host === 'off.example.com').disabled, true);
  assert.ok(!JSON.stringify(details).includes('private person'));

  asked.length = 0;
  assert.equal(await overview.domainDetails('../../billing/v1/subscriptions'), null);
  assert.deepEqual(asked, []);
});

test('unreadable name servers do not hide the DNS records', async () => {
  const overview = createOverview({
    hostinger: {
      readAccount: async () => account,
      readNameServers: async () => { throw new Error('not available'); },
      readZone: async () => [a('@', '192.0.2.1')],
    },
    readBilling: null,
  });
  const details = await overview.domainDetails('example.com');
  assert.equal(details.nameServersError, 'not available');
  assert.equal(details.usesHostingerDns, false);
  assert.equal(details.records.length, 1);
  assert.equal(details.recordsError, null);
});

test('SSL checks only accept websites found in our own DNS', async () => {
  const overview = createOverview({ hostinger: { readAccount: async () => account }, readBilling: null });
  assert.equal(overview.hasSite('abc.example.com'), false);
  assert.equal((await overview.read()).sites.length, 3);
  assert.equal(overview.hasSite('abc.example.com'), true);
  assert.equal(overview.hasSite('localhost'), false);
});
