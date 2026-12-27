import mysql from 'mysql2/promise';
import { openTunnel } from './tunnel.js';

const DAY_MS = 24 * 60 * 60 * 1000;
export const EXTRA_DAYS_AFTER_EXPIRY = 7;
export const DOWNLOAD_ONLY_DAYS = 2;

/** billing tables store "https://abc.example.com"; DNS gives "abc.example.com". */
export function toHost(url) {
  return String(url || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/[/:?#].*$/, '')
    .replace(/^www\./, '');
}

const addDays = (date, days) => new Date(date.getTime() + days * DAY_MS);

function timeline(kind, endsAt, extraDays, now) {
  const fullAccessUntil = addDays(endsAt, extraDays);
  const removeOn = addDays(fullAccessUntil, DOWNLOAD_ONLY_DAYS);
  let state = 'past_removal_date';
  if (now <= endsAt) state = kind;
  else if (now <= fullAccessUntil) state = 'extra_days';
  else if (now <= removeOn) state = 'download_only';
  return { state, endsAt, removeOn };
}

/**
 * Where a client stands. A removal date is only given when the records clearly
 * support one: missing records and cancellations never produce a date.
 */
export function clientStatus({ subscriptions = [], trials = [] } = {}, now = new Date()) {
  const running = (sub) => sub.status === 'active' && (!sub.ends_at || new Date(sub.ends_at) >= now);
  if (subscriptions.some((sub) => running(sub) && !sub.ends_at)) {
    return { state: 'subscribed', endsAt: null, removeOn: null };
  }

  const settled = subscriptions.filter((sub) => sub.status !== 'pending');
  const newest = settled.reduce((a, b) => (!a || b.id > a.id ? b : a), null);
  if (newest?.status === 'cancelled' && !subscriptions.some(running)) {
    // The owner has not confirmed whether cancelled clients get 2 days or 7 + 2.
    return { state: 'cancelled', endsAt: newest.grace_ends_at ? new Date(newest.grace_ends_at) : null, removeOn: null };
  }

  const timelines = [
    ...settled
      .filter((sub) => sub.ends_at && (sub.status === 'active' || sub.status === 'expired'))
      .map((sub) => timeline('subscribed', new Date(sub.ends_at), EXTRA_DAYS_AFTER_EXPIRY, now)),
    ...trials
      .filter((trial) => trial.trial_ends_at)
      .map((trial) => timeline('trial', new Date(trial.trial_ends_at), 0, now)),
  ];
  if (!timelines.length) return { state: 'no_record', endsAt: null, removeOn: null };
  return timelines.reduce((a, b) => (b.removeOn > a.removeOn ? b : a));
}

/** With a tunnel, host and port are the database's address as seen from the SSH server. */
export function createBillingReader({ tunnel, ...db }) {
  async function connect() {
    const link = tunnel && (await openTunnel(tunnel, { host: db.host, port: db.port }));
    try {
      const connection = await mysql.createConnection({ ...db, connectTimeout: 8000, timezone: 'Z', ...(link && { stream: link.stream }) });
      // A lost connection rejects the running query; without this listener it would also stop the app.
      connection.on('error', () => {});
      return { connection, close: () => { connection.destroy(); link?.close(); } };
    } catch (error) {
      link?.close();
      throw error;
    }
  }

  async function read() {
    const { connection, close } = await connect();
    try {
      // Second lock in case the database user has more rights than it should.
      await connection.query("SET time_zone = '+00:00'");
      await connection.query('SET SESSION TRANSACTION READ ONLY');
      return await readRows(connection);
    } finally {
      close();
    }
  }

  // People opening the page together share one read.
  let pending = null;
  return function readBilling() {
    pending ??= read().finally(() => { pending = null; });
    return pending;
  };
}

async function readRows(connection) {
  const [subscriptions] = await connection.query(
    'SELECT id, domain_url, status, ends_at, grace_ends_at FROM billing_subscriptions',
  );
  const [trials] = await connection.query(
    'SELECT domain_url, trial_ends_at FROM billing_policies WHERE trial_ends_at IS NOT NULL',
  );
  const [customers] = await connection.query(
    'SELECT domain_url, super_admin_name, mobile_number FROM billing_customers ORDER BY id',
  );

  const byHost = new Map();
  const entry = (url) => {
    const host = toHost(url);
    if (!byHost.has(host)) byHost.set(host, { subscriptions: [], trials: [], contact: null });
    return byHost.get(host);
  };
  subscriptions.forEach((row) => entry(row.domain_url).subscriptions.push(row));
  trials.forEach((row) => entry(row.domain_url).trials.push(row));
  customers.forEach((row) => {
    entry(row.domain_url).contact = { name: row.super_admin_name, mobile: row.mobile_number };
  });
  return byHost;
}
