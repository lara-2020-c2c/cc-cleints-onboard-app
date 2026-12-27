import test from 'node:test';
import assert from 'node:assert/strict';
import { certificatesLeft, createCertificates } from '../server/certificates.js';
import { openDatabase } from '../server/db.js';

const MINUTE = 60_000;
const NOW = Date.parse('2026-06-15T12:00:00Z');
const ago = (minutes) => NOW - minutes * MINUTE;
const left = (times) => certificatesLeft(times, NOW).left;

test('50 certificates at once, then one more every 202 minutes', () => {
  assert.deepEqual(certificatesLeft([], NOW), { left: 50, nextAt: null });
  assert.equal(left([ago(1)]), 49);
  const all = (minutes) => Array(50).fill(ago(minutes));
  assert.deepEqual(certificatesLeft(all(0), NOW), { left: 0, nextAt: new Date(NOW + 202 * MINUTE).toISOString() });
  assert.equal(left(all(201)), 0);
  assert.equal(left(all(202)), 1);
  assert.equal(left(all(7 * 24 * 60)), 49);
  assert.equal(left(all(202 * 50)), 50);
});

test('more than 50 in a week is possible, because certificates come back in between', () => {
  // 50 on the first day and 10 more two days later: 50 - 50 + 14.2 - 10 + 7.1 one day after that.
  assert.equal(left([...Array(50).fill(ago(3 * 1440)), ...Array(10).fill(ago(1440))]), 11);
});

function setup(live) {
  const sites = Object.keys(live).map((host) => ({ host, parentDomain: 'example.com', ip: '192.0.2.1', serverName: 'one' }));
  const reads = [];
  const certificates = createCertificates({
    db: openDatabase(':memory:'),
    overview: { snapshot: async () => ({ inventory: { sites } }) },
    read: async (host) => {
      reads.push(host);
      const { names = [host, `www.${host}`], minutes, issuer = "Let's Encrypt" } = live[host];
      if (minutes === undefined) throw new Error('no answer');
      return { certificate: { subjectaltname: names.map((name) => `DNS:${name}`).join(', '), valid_from: new Date(Date.now() - minutes * MINUTE).toUTCString(), issuer: { O: issuer } } };
    },
  });
  return { certificates, live, reads };
}

test('certificates made outside the app count, shared and foreign ones do not count twice', async () => {
  const shared = ['c.example.com', 'd.example.com'];
  const { certificates, reads } = setup({
    'a.example.com': { minutes: 5 },
    'b.example.com': { minutes: 5 },
    'c.example.com': { minutes: 5, names: shared },
    'd.example.com': { minutes: 5, names: [...shared].reverse() },
    'other.example.com': { minutes: 5, names: ['www.somewhere.test'] },
    'paid.example.com': { minutes: 5, issuer: 'Another company' },
    'down.example.com': {},
  });
  const usage = await certificates.usage('example.com');
  assert.equal(usage.left, 47);
  assert.equal(usage.unread, 1);
  await certificates.usage('example.com');
  assert.equal(reads.length, 7);
});

test('a renewed certificate does not use up the limit', async () => {
  const { certificates, live } = setup({ 'a.example.com': { minutes: 60 * 1440 } });
  assert.equal((await certificates.usage('example.com')).left, 50);
  live['a.example.com'].minutes = 5;
  assert.equal((await certificates.usage('example.com', { fresh: true })).left, 50);
});
