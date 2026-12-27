import { buildInventory, listRecords } from './inventory.js';
import { clientStatus } from './billing.js';

const CACHE_MS = 10 * 60 * 1000;

/** Combines live Hostinger data with live billing data. Nothing here has a sample fallback. */
export function createOverview({ hostinger, readBilling }) {
  let account = null;
  let inventory = null;
  let syncedAt = null;
  let pending = null;

  function sync() {
    pending ??= hostinger
      .readAccount()
      .then((result) => {
        account = result;
        inventory = buildInventory(account);
        syncedAt = new Date();
      })
      .finally(() => {
        pending = null;
      });
    return pending;
  }

  async function billingRows() {
    if (!readBilling) return { status: 'not_connected', rows: null };
    try {
      return { status: 'connected', rows: await readBilling() };
    } catch (error) {
      console.error('Billing database read failed:', error.code || error.message);
      return { status: 'error', rows: null };
    }
  }

  async function read({ force = false } = {}) {
    if (!hostinger) {
      return { hostinger: { status: 'not_connected' }, billing: { status: readBilling ? 'connected' : 'not_connected' } };
    }

    let error = null;
    if (force || !syncedAt || Date.now() - syncedAt.getTime() > CACHE_MS) {
      try {
        await sync();
      } catch (failure) {
        console.error('Hostinger sync failed:', failure.message);
        error = failure.message;
      }
    }
    if (!inventory) return { hostinger: { status: 'error', message: error }, billing: { status: 'not_connected' } };

    const billing = await billingRows();
    return {
      // An older successful sync may still be shown; the page displays its time and this error.
      hostinger: { status: error ? 'stale' : 'connected', message: error, syncedAt },
      billing: { status: billing.status },
      servers: inventory.servers,
      domains: inventory.domains,
      sites: inventory.sites.map((site) => {
        const row = billing.rows?.get(site.host);
        return {
          ...site,
          billing: billing.rows ? clientStatus(row) : null,
          contact: row?.contact ?? null,
        };
      }),
    };
  }

  /**
   * For decisions that must not rely on old data: throws instead of returning a stale copy.
   * freshDomains are read again now. Only those, because a full read uses most of
   * Hostinger's 90 requests a minute.
   */
  async function snapshot({ freshDomains = [], withBilling = true } = {}) {
    const unavailable = (message) => Object.assign(new Error(message), { status: 503, expose: true });
    if (!hostinger) throw unavailable('Hostinger is not connected.');
    try {
      if (!syncedAt || Date.now() - syncedAt.getTime() > CACHE_MS) await sync();
      const known = account.portfolio.map((item) => item.domain);
      const zones = {};
      for (const domain of known.filter((item) => freshDomains.includes(item.toLowerCase()))) {
        zones[domain] = { records: await hostinger.readZone(domain) };
      }
      account = { ...account, zones: { ...account.zones, ...zones } };
      inventory = buildInventory(account);
    } catch (failure) {
      throw unavailable(failure.message);
    }
    if (!withBilling) return { inventory };
    const billing = await billingRows();
    if (billing.status === 'error') throw unavailable('The billing database could not be read, so old client names cannot be checked.');
    return { inventory, billingRows: billing.rows };
  }

  /** Read live from Hostinger. Returns null for a domain that is not in the account. */
  async function domainDetails(domain) {
    if (!inventory) await read();
    if (!inventory?.domains.some((item) => item.domain === domain)) return null;
    // One part failing must not hide the other.
    const [names, zone] = await Promise.allSettled([hostinger.readNameServers(domain), hostinger.readZone(domain)]);
    const nameServers = names.value ?? [];
    return {
      domain,
      nameServers,
      nameServersError: names.reason?.message ?? null,
      usesHostingerDns: nameServers.length > 0 && nameServers.every((name) => name.endsWith('.dns-parking.com')),
      records: listRecords(domain, zone.value ?? [], inventory.servers),
      recordsError: zone.reason?.message ?? null,
    };
  }

  const hasDomain = async (domain) => (await snapshot({ withBilling: false })).inventory.domains.some((item) => item.domain === domain);

  return { read, snapshot, domainDetails, hasDomain, hasSite: (host) => Boolean(inventory?.sites.some((site) => site.host === host)) };
}
