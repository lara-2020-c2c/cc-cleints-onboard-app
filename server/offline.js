import { normalizeMobile, whyNotCreatable } from './onboarding.js';
import { createRemote, describe, dnsNames, openSite, plainName, problem, recordsFor } from './remote.js';

// Large, because clients that share an SSL certificate then need only one new certificate for the whole group.
const GROUP = 100;
const [CHECK, SERVER, DNS, GONE] = [0, 1, 2, 3];
export const OFFLINE_STEPS = [
  'Checking the DNS records',
  'Switching the client off on the server',
  'Removing the DNS records',
  'Checking that the website is gone',
];

const plainValue = (value) => value.trim().toLowerCase().replace(/\.$/, '');
const stillOpens = (host, ip) => openSite(host, ip, '/api/health').then((status) => status === 200, () => false);

/** Takes the websites of clients offline. Their data stays in the client app, so they can be brought back. */
export function createOffline({ onboarding, overview, hostinger, audit, targets, privateKey, run, siteOpens = stillOpens, isDeploying = () => false }) {
  const remote = createRemote({ privateKey, run });

  const recordsOf = async (item, zones) => {
    if (!zones.has(item.mainDomain)) zones.set(item.mainDomain, await hostinger.readZone(item.mainDomain));
    return zones.get(item.mainDomain);
  };

  /** Returns the records of this website that still exist, after making sure that they are only its own. */
  async function ownRecords(item, ip, zones) {
    const zone = await recordsOf(item, zones);
    // Another name that follows this website would stop working with it.
    const follower = zone.find((set) => set.type === 'CNAME' && !dnsNames(item).includes(plainName(set.name, item.mainDomain))
      && set.records.some((record) => [item.host, `www.${item.host}`].includes(plainValue(record.content))));
    if (follower) throw problem(`The DNS record ${follower.name} of ${item.mainDomain} depends on this website. Check it in Hostinger first.`);
    return dnsNames(item).flatMap((name) => {
      const sets = recordsFor(zone, item, name);
      if (!sets.length) return [];
      const [{ type, records }] = sets;
      const content = records[0]?.content ?? '';
      const isOurs = sets.length === 1 && records.length === 1
        && ((type === 'A' && content.trim() === ip) || (type === 'CNAME' && plainValue(content) === item.host));
      if (!isOurs) throw problem(`${name === '@' ? item.mainDomain : `${name}.${item.mainDomain}`} has other DNS records than those for ${item.server}. Check them in Hostinger first.`);
      return [{ name, type, content }];
    });
  }

  async function fail(items, step, error, user) {
    const message = describe(error);
    console.error(`Taking ${items.length === 1 ? items[0].host : `${items.length} clients`} offline, step ${step + 1}:`, error.message);
    await onboarding.update(items.map((item) => item.id), { status: 'remove_failed', step, error: message });
    for (const item of items) audit.record(user, 'clients.offline_failed', `${item.host}: ${OFFLINE_STEPS[step]}: ${message}`);
  }

  async function each(items, step, user, task) {
    const done = [];
    for (const item of items) {
      try {
        await onboarding.update(item.id, { step });
        await task(item);
        done.push(item);
      } catch (error) {
        await fail([item], step, error, user);
      }
    }
    return done;
  }

  /** For websites from before this app: keeps what is needed to bring them back. Only reads. */
  async function lookUp(items, ip, target) {
    const unknown = items.filter((item) => item.imported && item.hasData === undefined);
    if (!unknown.length) return;
    const { known } = await remote('look', unknown, ip, target, 10 * 60 * 1000);
    for (const item of unknown) {
      const found = known.get(item.host);
      if (!found) throw problem('The server gave an unexpected answer');
      const client = { host: item.host, clientName: found.admin, mobile: normalizeMobile(found.mobile) };
      item.hasData = found.hasData;
      await onboarding.update(item.id, { hasData: found.hasData, ...(whyNotCreatable(client) ? {} : client) });
    }
  }

  async function switchOff(items, ip, target, user) {
    if (!items.length) return [];
    try {
      await onboarding.update(items.map((item) => item.id), { step: SERVER });
      await lookUp(items, ip, target);
      await onboarding.update(items.map((item) => item.id), { step: SERVER, removalStarted: true });
      const { failed } = await remote('offline', items, ip, target, 60 * 60 * 1000);
      for (const item of items.filter((entry) => failed.has(entry.host))) await fail([item], SERVER, problem(failed.get(item.host)), user);
      return items.filter((item) => !failed.has(item.host));
    } catch (error) {
      await fail(items, SERVER, error, user);
      return [];
    }
  }

  async function workOnServer(items, ip, target, user) {
    for (let from = 0; from < items.length; from += GROUP) {
      const before = new Map();
      let group = await each(items.slice(from, from + GROUP), CHECK, user, (item) => ownRecords(item, ip, before));
      group = await switchOff(group, ip, target, user);
      group = await each(group, DNS, user, async (item) => {
        for (const record of await ownRecords(item, ip, before)) await hostinger.removeRecord(item.mainDomain, record);
      });
      const after = new Map();
      group = await each(group, GONE, user, async (item) => {
        const zone = await recordsOf(item, after);
        if (dnsNames(item).some((name) => recordsFor(zone, item, name).length)) throw problem('Hostinger still shows a DNS record. Try again in a minute.');
        if (await siteOpens(item.host, ip)) throw problem('The website still opens.');
        await onboarding.update(item.id, { status: 'offline', offlineAt: new Date().toISOString(), dnsStarted: false, hasCertificate: false, removalStarted: false, before: undefined, step: null });
        audit.record(user, 'clients.taken_offline', `${item.host} on ${item.server}. ${item.hasData === false ? 'It had no data in the client app.' : 'Its data was kept.'}`);
      });
      // When a whole group fails, the next ones would too.
      if (!group.length) {
        await onboarding.release(items.slice(from + GROUP).map((item) => item.id));
        break;
      }
    }
  }

  async function work(items, addressOf, user) {
    const servers = Map.groupBy(items, (item) => item.server);
    await Promise.all([...servers].map(([name, list]) => workOnServer(list, addressOf(name), targets[name], user)
      .catch((error) => fail(list.filter((item) => onboarding.find(item.id)?.status === 'removing'), CHECK, error, user))));
    await overview.snapshot({ freshDomains: [...new Set(items.map((item) => item.mainDomain))], withBilling: false }).catch(() => {});
  }

  return {
    /**
     * Starts the work and returns at once; the saved list shows the progress.
     * hosts are websites that are not on that list, because they were made before this app.
     */
    async start(ids, user, hosts = []) {
      const { inventory } = await overview.snapshot({ withBilling: false });
      const wanted = new Set(hosts);
      const sites = inventory.sites.filter((site) => wanted.has(site.host)).map((site) => ({
        host: site.host,
        subdomain: site.type === 'main' ? '' : site.host.slice(0, -site.parentDomain.length - 1),
        mainDomain: site.parentDomain,
        server: site.serverName,
      }));
      if (!sites.length && !ids.some((id) => onboarding.find(id))) return null;
      const serverOf = (name) => inventory.servers.find((entry) => entry.name === name);
      const { items, skipped } = await onboarding.beginRemoval(ids, (item) => {
        if (!targets[item.server]) return `${item.server ?? 'Its server'} is not set up for this app.`;
        if (targets[item.server].keep?.includes(item.host)) return `${item.host} must stay online.`;
        if (isDeploying(item.server)) return `${item.server} is being updated. Wait until that is finished.`;
        const server = serverOf(item.server);
        return server?.state === 'running' && server.ips[0] ? null : `${item.server} is not running.`;
      }, sites, user);
      audit.record(user, 'clients.offline_started', items.map((item) => item.host).join(', '));
      return { items, skipped, finished: work(items, (name) => serverOf(name).ips[0], user) };
    },
  };
}
