const BASE_URL = 'https://developers.hostinger.com';
const MAX_ATTEMPTS = 3;
const DNS_CONCURRENCY = 3;
// Hostinger blocks IPs that keep hitting the limit, so stop a little before it.
const RATE_LIMIT_RESERVE = 5;
// The normal limit is over within a minute. When Hostinger asks for a longer pause, it has blocked this address.
const LONGEST_PAUSE_S = 65;

export class HostingerError extends Error {
  constructor(message, status = null) {
    super(message);
    this.status = status;
  }
}

/** Hostinger blocks an address for up to an hour. Asking again before that could make it last longer. */
export class HostingerBlockedError extends HostingerError {
  constructor(until) {
    const time = new Date(until + 60_000).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' });
    super(`Hostinger is blocking requests from this app, because there were too many. Try again after ${time} (India time).`, 429);
  }
}

function describe(status) {
  if (status === 401) return 'Hostinger rejected the API token. Check HOSTINGER_API_TOKEN in the .env file.';
  if (status === 403) return 'The Hostinger API token is not allowed to do this.';
  if (status === 429) return 'Hostinger rate limit reached. Try again in a minute.';
  return `Hostinger returned an error (${status}).`;
}

/**
 * The token has full account permissions, so this client can only read, with two exceptions:
 * addAddress adds one DNS record, and removeRecord removes one with exactly the given value.
 */
export function createHostingerClient({
  token,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  let resumeAt = 0;
  let blockedUntil = 0;

  async function waitForTurn() {
    const wait = resumeAt - Date.now();
    if (wait > 0) await sleep(wait);
    // Nothing is sent during a block.
    if (blockedUntil > Date.now()) throw new HostingerBlockedError(blockedUntil);
  }

  /** After a refusal for being too fast. */
  function pause(seconds) {
    if (seconds > LONGEST_PAUSE_S) {
      blockedUntil = Date.now() + seconds * 1000;
      throw new HostingerBlockedError(blockedUntil);
    }
    resumeAt = Date.now() + seconds * 1000;
  }

  function obeyLimit(response) {
    const limit = /r=(\d+);\s*t=(\d+)/.exec(response.headers.get('ratelimit') || '');
    if (limit && Number(limit[1]) <= RATE_LIMIT_RESERVE) resumeAt = Date.now() + Number(limit[2]) * 1000;
  }

  async function get(path) {
    for (let attempt = 1; ; attempt += 1) {
      await waitForTurn();

      let response;
      try {
        response = await fetchImpl(BASE_URL + path, {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout(20_000),
        });
      } catch {
        if (attempt < MAX_ATTEMPTS) continue;
        throw new HostingerError('Could not reach the Hostinger API.');
      }

      obeyLimit(response);

      if (response.ok) {
        const body = await response.json();
        return Array.isArray(body) ? body : (body?.data ?? body);
      }

      const retryAfter = Number(response.headers.get('retry-after')) || attempt;
      if (response.status === 429) pause(retryAfter);
      const retryable = response.status === 429 || response.status >= 500;
      if (!retryable || attempt >= MAX_ATTEMPTS) {
        throw new HostingerError(describe(response.status), response.status);
      }
      pause(Math.min(retryAfter, LONGEST_PAUSE_S));
    }
  }

  /** Only repeated when Hostinger refused it for being too fast, because then nothing was changed. */
  async function write(method, path, body, attempt = 1) {
    await waitForTurn();
    let response;
    try {
      response = await fetchImpl(BASE_URL + path, {
        method,
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new HostingerError('Could not reach the Hostinger API.');
    }
    obeyLimit(response);
    if (response.status === 429) {
      pause(Number(response.headers.get('retry-after')) || 60);
      if (attempt < MAX_ATTEMPTS) return write(method, path, body, attempt + 1);
    }
    if (!response.ok) throw new HostingerError(describe(response.status), response.status);
  }

  /** Adds one A record and leaves every existing record alone. */
  const addAddress = (domain, name, ip) =>
    write('POST', `/api/dns/v1/zones/${encodeURIComponent(domain)}/records`, { name, type: 'A', content: ip, ttl: 14400 });

  /** Removes one record of a website. Without `content` Hostinger would remove every such record of this name, so it is required here. */
  async function removeRecord(domain, { name, type, content }) {
    if (!name || !content || !['A', 'CNAME'].includes(type)) throw new Error('The name, type and value of a website record are required');
    await write('DELETE', `/api/dns/v1/zones/${encodeURIComponent(domain)}`, { filters: [{ name, type, content }] })
      .catch((error) => {
        // Nothing with this address is there any more, which is what we want.
        if (error.status !== 404) throw error;
      });
  }

  const readZone = (domain) => get(`/api/dns/v1/zones/${encodeURIComponent(domain)}`);

  /** The full answer also holds the owner's contact details; only the name servers leave this function. */
  async function readNameServers(domain) {
    const details = await get(`/api/domains/v1/portfolio/${encodeURIComponent(domain)}`)
      .catch((error) => {
        if (error.status === 404) throw new HostingerError('Hostinger has no name servers for this domain yet. Its setup may not be finished.', 404);
        throw error;
      });
    return Object.values(details.name_servers ?? {}).filter(Boolean).map((name) => name.toLowerCase());
  }

  /** Reads everything the dashboard needs. A single unreadable DNS zone does not fail the sync. */
  async function readAccount() {
    const vms = await get('/api/vps/v1/virtual-machines');
    const subscriptions = await get('/api/billing/v1/subscriptions');
    const portfolio = (await get('/api/domains/v1/portfolio')).filter((item) => item.domain);

    const zones = {};
    const queue = portfolio.map((item) => item.domain);
    const worker = async () => {
      while (queue.length) {
        const domain = queue.shift();
        try {
          zones[domain] = { records: await readZone(domain) };
        } catch (error) {
          // Without this, all remaining domains would look empty.
          if (error.status === 401 || error instanceof HostingerBlockedError) throw error;
          zones[domain] = { records: [], error: error.message };
        }
      }
    };
    await Promise.all(Array.from({ length: DNS_CONCURRENCY }, worker));

    return { vms, subscriptions, portfolio, zones };
  }

  return { readAccount, readZone, readNameServers, addAddress, removeRecord };
}
