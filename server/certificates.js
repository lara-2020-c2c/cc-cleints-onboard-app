import { readCertificate } from './ssl.js';

// Let's Encrypt, per main domain and for everyone together: 50 new certificates,
// and one more every 202 minutes. https://letsencrypt.org/docs/rate-limits/
const LIMIT = 50;
const PER_DOMAIN = { limit: LIMIT, refillMs: 202 * 60 * 1000 };
const CACHE_MS = 10 * 60 * 1000;
const READERS = 25;

/** How many more are possible now under a limit that refills one at a time, given when the earlier ones were. */
export function roomLeft(times, { limit, refillMs }, now = Date.now()) {
  let left = limit;
  let last = 0;
  for (const time of times.filter((value) => value <= now).sort((a, b) => a - b)) {
    left = Math.max(0, Math.min(limit, left + (time - last) / refillMs) - 1);
    last = time;
  }
  left = Math.min(limit, left + (now - last) / refillMs);
  // Rounded first, so tiny calculation errors never hide a whole certificate.
  const whole = Math.floor(Number(left.toFixed(6)));
  return { left: whole, nextAt: whole < limit ? new Date(now + (whole + 1 - left) * refillMs).toISOString() : null };
}

export const certificatesLeft = (issuedTimes, now) => roomLeft(issuedTimes, PER_DOMAIN, now);

/**
 * Counts certificates by looking at the ones the live websites use, so those made outside this app
 * count too. The first date of every certificate is remembered: a renewal covers the same names
 * and does not use up the limit.
 */
export function createCertificates({ db, overview, read = readCertificate }) {
  const remember = db.prepare(`
    INSERT INTO certificates (domain, names, issued_at) VALUES (?, ?, ?)
    ON CONFLICT (domain, names) DO UPDATE SET issued_at = min(issued_at, excluded.issued_at)`);
  const known = db.prepare('SELECT issued_at FROM certificates WHERE domain = ?');
  const cache = new Map();
  let lastRead = Promise.resolve();
  // A server that never answers would otherwise take seconds for each of its websites.
  const silent = new Map();
  const isSilent = (ip) => silent.get(ip)?.count >= READERS && Date.now() - silent.get(ip).at < CACHE_MS;

  async function readDomain(domain) {
    const { inventory } = await overview.snapshot({ withBilling: false });
    const queue = inventory.sites.filter((site) => site.parentDomain === domain && site.serverName);
    let unread = 0;
    const worker = async () => {
      while (queue.length) {
        const { host, ip } = queue.pop();
        if (isSilent(ip)) {
          unread += 1;
          continue;
        }
        try {
          const { certificate } = await read(host, { ip, timeoutMs: 4000 });
          silent.delete(ip);
          const names = (certificate?.subjectaltname ?? '').toLowerCase().split(', ').map((name) => name.replace(/^dns:/, '')).sort();
          // A server without a certificate for this site answers with another site's.
          const isOwn = names.some((name) => name === domain || name.endsWith(`.${domain}`));
          if (isOwn && certificate.issuer?.O === "Let's Encrypt") remember.run(domain, names.join(' '), Date.parse(certificate.valid_from));
        } catch {
          unread += 1;
          silent.set(ip, { count: (silent.get(ip)?.count ?? 0) + 1, at: Date.now() });
        }
      }
    };
    await Promise.all(Array.from({ length: READERS }, worker));
    return unread;
  }

  return {
    async usage(domain, { fresh = false } = {}) {
      let entry = cache.get(domain);
      if (!entry || fresh || Date.now() - entry.at > CACHE_MS) {
        // One main domain after the other, so counting all of them does not open too many connections.
        entry = { at: Date.now(), unread: lastRead.then(() => readDomain(domain)) };
        lastRead = entry.unread.catch(() => {});
        cache.set(domain, entry);
        entry.unread.catch(() => cache.delete(domain));
      }
      const unread = await entry.unread;
      return { domain, limit: LIMIT, unread, ...certificatesLeft(known.all(domain).map((row) => row.issued_at)) };
    },
  };
}
