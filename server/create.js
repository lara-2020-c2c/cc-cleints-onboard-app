import { Resolver, resolve4, resolveNs } from 'node:dns/promises';
import { roomLeft } from './certificates.js';
import { canCreateOn, needsCertificate, whyNotCreatable } from './onboarding.js';
import { createRemote, describe, dnsNames, openSite, problem, recordsFor } from './remote.js';

const DNS_WAIT_MS = 3 * 60 * 1000;
// Clients are prepared in small groups, so a stop or a broken server never leaves many of them half done.
const GROUP = 20;
// Let's Encrypt lets one server ask for 300 certificates in 3 hours, and one more every 36 seconds.
const ORDERS = { limit: 280, refillMs: 36_000 };

const [DNS, DNS_WAIT, NGINX, SSL, CLIENT, WEBSITE] = [0, 1, 2, 3, 4, 5];
export const STEPS = [
  'Adding the DNS records',
  'Waiting for the DNS records to work',
  'Setting up Nginx',
  'Getting the SSL certificate',
  'Adding the client and restarting the client app',
  'Checking the website',
];

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Asks the domain's own name servers, because other DNS servers may remember an old answer. */
async function waitForDns(domain, hosts, ip, until) {
  const servers = (await Promise.all((await resolveNs(domain)).map((name) => resolve4(name)))).map((list) => list[0]);
  const resolvers = servers.map((server) => {
    const resolver = new Resolver({ timeout: 3000, tries: 1 });
    resolver.setServers([server]);
    return resolver;
  });
  for (;;) {
    const answers = await Promise.all(resolvers.flatMap((resolver) => hosts.map((host) => resolver.resolve4(host).catch(() => []))));
    if (answers.every((list) => list.length === 1 && list[0] === ip)) return;
    if (Date.now() > until) throw problem('The new DNS records are not working yet. Try again in a few minutes.');
    await wait(5000);
  }
}

async function checkSite(host, ip) {
  for (const name of [host, `www.${host}`]) {
    // The page itself, then the client app behind it. The app refuses addresses it doesn't know.
    for (const path of ['/', '/api/health']) {
      const status = await openSite(name, ip, path).catch((error) => { throw problem(`https://${name} does not open (${error.code || error.message})`); });
      if (status !== 200) throw problem(`https://${name}${path} answered with error ${status}`);
    }
  }
}

export function createCreator({
  onboarding, overview, hostinger, audit, targets, privateKey, certificates, isDeploying = () => false,
  run, dnsReady = waitForDns, siteReady = checkSite, sleep = wait,
}) {
  const remote = createRemote({ privateKey, run });
  let stopping = false;
  const orders = new Map();

  async function addDns(item, ip, zones) {
    const names = dnsNames(item);
    if (!zones.has(item.mainDomain)) zones.set(item.mainDomain, await hostinger.readZone(item.mainDomain));
    const missing = [];
    for (const name of names) {
      const found = recordsFor(zones.get(item.mainDomain), item, name);
      const isOurs = item.dnsStarted && found.length === 1 && found[0].type === 'A'
        && found[0].records.length === 1 && found[0].records[0].content.trim() === ip;
      if (!found.length) missing.push(name);
      else if (!isOurs) throw problem(`${name === '@' ? item.mainDomain : `${name}.${item.mainDomain}`} already has a different DNS record. Nothing was changed.`);
    }
    // Remembered first: if the app stops halfway, these records are known to be ours.
    if (!item.dnsStarted) await onboarding.update(item.id, { dnsStarted: true });
    for (const name of missing) await hostinger.addAddress(item.mainDomain, name, ip);
  }

  async function getCertificate(item, ip, target) {
    if (needsCertificate(item)) {
      const times = orders.get(ip) ?? [];
      orders.set(ip, times);
      for (let room = roomLeft(times, ORDERS); room.left < 1; room = roomLeft(times, ORDERS)) await sleep(new Date(room.nextAt) - Date.now() + 100);
      times.push(Date.now());
    }
    await remote('ssl', [item], ip, target);
    await onboarding.update(item.id, { hasCertificate: true });
  }

  async function fail(items, step, error, user) {
    const message = describe(error);
    console.error(`${items.length === 1 ? items[0].host : `${items.length} clients`}, step ${step + 1}:`, error.message);
    await onboarding.update(items.map((item) => item.id), { status: 'failed', step, error: message });
    for (const item of items) audit.record(user, 'clients.create_failed', `${item.host}: ${STEPS[step]}: ${message}`);
  }

  /** One step for several clients. Returns those that succeeded; one failure does not stop the others. */
  async function each(items, step, user, task) {
    const done = [];
    for (const item of items) {
      try {
        await onboarding.update(item.id, { status: 'creating', step });
        await task(item);
        done.push(item);
      } catch (error) {
        await fail([item], step, error, user);
      }
    }
    return done;
  }

  /** One step for several clients in a single run on the server. Returns those that succeeded. */
  async function together(items, step, user, name, ip, target, timeoutMs) {
    if (!items.length) return [];
    try {
      await onboarding.update(items.map((item) => item.id), { status: 'creating', step });
      const { failed } = await remote(name, items, ip, target, timeoutMs);
      for (const item of items.filter((entry) => failed.has(entry.host))) await fail([item], step, problem(failed.get(item.host)), user);
      return items.filter((item) => !failed.has(item.host));
    } catch (error) {
      await fail(items, step, error, user);
      return [];
    }
  }

  async function workOnServer(items, ip, target, user) {
    try {
      // Before any DNS record is added: can we log in, and is everything there?
      await remote('check', items.slice(0, 1), ip, target);
    } catch (error) {
      await fail(items, DNS, error, user);
      return;
    }

    const prepared = [];
    for (let from = 0; from < items.length; from += GROUP) {
      const zones = new Map();
      let group = await each(items.slice(from, from + GROUP), DNS, user, (item) => addDns(item, ip, zones));
      const until = Date.now() + DNS_WAIT_MS;
      group = await each(group, DNS_WAIT, user, (item) => dnsReady(item.mainDomain, [item.host, `www.${item.host}`], ip, until));
      group = await together(group, NGINX, user, 'nginx', ip, target);
      group = await each(group, SSL, user, (item) => getCertificate(item, ip, target));
      group = await together(group, SSL, user, 'https', ip, target);
      await onboarding.update(group.map((item) => item.id), { status: 'prepared', step: CLIENT });
      prepared.push(...group);
      // When a whole group fails, the next ones would too.
      if (stopping || !group.length) {
        await onboarding.release(items.slice(from + GROUP).map((item) => item.id));
        break;
      }
    }

    // The only restart, for all clients of this server together.
    const added = await together(prepared, CLIENT, user, 'clients', ip, target, 60 * 60 * 1000);
    await each(added, WEBSITE, user, async (item) => {
      await siteReady(item.host, ip);
      await onboarding.update(item.id, { status: 'created', createdAt: item.createdAt ?? new Date().toISOString(), offlineAt: null, imported: undefined, hasData: undefined });
      audit.record(user, 'clients.created', `${item.host} created on ${item.server}`);
    });
  }

  async function work(items, addressOf, user) {
    const servers = Map.groupBy(items, (item) => item.server);
    await Promise.all([...servers].map(([name, list]) => workOnServer(list, addressOf(name), targets[name], user)
      .catch((error) => fail(list.filter((item) => ['queued', 'creating', 'prepared'].includes(onboarding.find(item.id)?.status)), DNS, error, user))));
    // So the Websites page shows the new addresses. Not important enough to report as a failure.
    await overview.snapshot({ freshDomains: [...new Set(items.map((item) => item.mainDomain))], withBilling: false }).catch(() => {});
  }

  return {
    /** Starts the work and returns at once; the saved list shows the progress. */
    async start(ids, user) {
      const { inventory } = await overview.snapshot({ withBilling: false });
      const wanted = ids.map((id) => onboarding.find(id)).filter(Boolean);
      if (!wanted.length) return null;
      const serverOf = (name) => inventory.servers.find((entry) => entry.name === name);

      // Counted before anything is added. Clients that already have a certificate need no new one.
      const usage = new Map();
      for (const domain of new Set(wanted.filter((item) => canCreateOn(targets[item.server]) && needsCertificate(item)).map((item) => item.mainDomain))) {
        usage.set(domain, await certificates.usage(domain, { fresh: true }));
      }
      const { items, skipped } = await onboarding.begin(ids, (item) => {
        if (!canCreateOn(targets[item.server])) return `Creating clients is not set up for ${item.server} yet.`;
        if (isDeploying(item.server)) return `${item.server} is being updated. Wait until that is finished.`;
        const unknown = whyNotCreatable(item);
        if (unknown) return unknown;
        const server = serverOf(item.server);
        if (server?.state !== 'running' || !server.ips[0]) return `${item.server} is not running.`;
        if (!needsCertificate(item)) return null;
        const room = usage.get(item.mainDomain);
        if (room.left < 1) return `No more new SSL certificates are possible for ${item.mainDomain} right now. One more becomes possible about every 3.5 hours.`;
        room.left -= 1;
        return null;
      });
      stopping = false;
      audit.record(user, 'clients.create_started', items.length === 1
        ? `${items[0].host} on ${items[0].server}`
        : `${items.length} clients on ${[...new Set(items.map((item) => item.server))].join(', ')}`);
      return { items, skipped, finished: work(items, (name) => serverOf(name).ips[0], user) };
    },
    /** Finishes the clients that were already begun and puts the others back to waiting. */
    stop(user) {
      if (!onboarding.isCreating()) return false;
      stopping = true;
      audit.record(user, 'clients.create_stopped', 'No further clients are started');
      return true;
    },
  };
}
