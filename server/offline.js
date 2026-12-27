import { createRemote, describe, openSite, plainName, problem } from './remote.js';

const GROUP = 20;
const [CHECK, SERVER, DNS, GONE] = [0, 1, 2, 3];
export const OFFLINE_STEPS = [
  'Checking the DNS records',
  'Switching the client off on the server',
  'Removing the DNS records',
  'Checking that the website is gone',
];

const namesOf = (item) => [item.subdomain, `www.${item.subdomain}`];
const stillOpens = (host, ip) => openSite(host, ip, '/api/health').then((status) => status === 200, () => false);

/** Takes the websites of clients offline. Their data stays in the client app, so they can be brought back. */
export function createOffline({ onboarding, overview, hostinger, audit, targets, privateKey, run, siteOpens = stillOpens }) {
  const remote = createRemote({ privateKey, run });

  const recordsOf = async (item, zones) => {
    if (!zones.has(item.mainDomain)) zones.set(item.mainDomain, await hostinger.readZone(item.mainDomain));
    return zones.get(item.mainDomain);
  };
  const setsOf = (zone, item, name) => zone.filter((set) => plainName(set.name, item.mainDomain) === name);

  /** Returns the names that still have a record, after making sure that these records are only ours. */
  async function ownNames(item, ip, zones) {
    const zone = await recordsOf(item, zones);
    return namesOf(item).filter((name) => {
      const sets = setsOf(zone, item, name);
      if (!sets.length) return false;
      const isOurs = sets.length === 1 && sets[0].type === 'A' && sets[0].records.length === 1 && sets[0].records[0].content.trim() === ip;
      if (!isOurs) throw problem(`${name}.${item.mainDomain} has other DNS records than those for ${item.server}. Check them in Hostinger first.`);
      return true;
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

  async function switchOff(items, ip, target, user) {
    if (!items.length) return [];
    try {
      await onboarding.update(items.map((item) => item.id), { step: SERVER, removalStarted: true });
      const failed = await remote('offline', items, ip, target, 30 * 60 * 1000);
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
      let group = await each(items.slice(from, from + GROUP), CHECK, user, (item) => ownNames(item, ip, before));
      group = await switchOff(group, ip, target, user);
      group = await each(group, DNS, user, async (item) => {
        for (const name of await ownNames(item, ip, before)) await hostinger.removeAddress(item.mainDomain, name, ip);
      });
      const after = new Map();
      group = await each(group, GONE, user, async (item) => {
        const zone = await recordsOf(item, after);
        if (namesOf(item).some((name) => setsOf(zone, item, name).length)) throw problem('Hostinger still shows a DNS record. Try again in a minute.');
        if (await siteOpens(item.host, ip)) throw problem('The website still opens.');
        await onboarding.update(item.id, { status: 'offline', offlineAt: new Date().toISOString(), dnsStarted: false, hasCertificate: false, removalStarted: false, before: undefined, step: null });
        audit.record(user, 'clients.taken_offline', `${item.host} on ${item.server}. Its data was kept.`);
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
    /** Starts the work and returns at once; the saved list shows the progress. */
    async start(ids, user) {
      const { inventory } = await overview.snapshot({ withBilling: false });
      if (!ids.some((id) => onboarding.find(id))) return null;
      const serverOf = (name) => inventory.servers.find((entry) => entry.name === name);
      const { items, skipped } = await onboarding.beginRemoval(ids, (item) => {
        if (!targets[item.server]) return `${item.server} is not set up for this app.`;
        const server = serverOf(item.server);
        return server?.state === 'running' && server.ips[0] ? null : `${item.server} is not running.`;
      });
      audit.record(user, 'clients.offline_started', items.map((item) => item.host).join(', '));
      return { items, skipped, finished: work(items, (name) => serverOf(name).ips[0], user) };
    },
  };
}
