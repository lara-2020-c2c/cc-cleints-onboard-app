import { randomUUID } from 'node:crypto';
import http from 'node:http';
import tls from 'node:tls';
import { targets } from './targets.js';

const MAX_ROWS = 2000;
const MAX_NAME = 100;
const NAME_TOO_LONG = `Use ${MAX_NAME} characters or fewer`;
const BAD_DAY = 'Enter a real date as dd-mm-yyyy, for example 31-01-2027';
const SUBDOMAIN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const RESERVED = new Set([
  'www', 'mail', 'webmail', 'smtp', 'imap', 'pop', 'pop3', 'ftp', 'ns1', 'ns2', 'api', 'admin',
  'control', 'cpanel', 'whm', 'autodiscover', 'autoconfig', 'localhost',
]);

// Servers that host client websites are named "<something>.clients" in Hostinger, or are set up in targets.js.
export const canCreateOn = (target) => Boolean(target) && target.create !== false;
export const isClientServer = (server) => server.name.endsWith('.clients') || server.name in targets;

const CREATING = ['queued', 'creating', 'prepared'];
const BUSY = [...CREATING, 'removing'];
// Clients that had their website. Bringing one back asks for the same certificate again, which does not count.
const HAD_WEBSITE = ['created', 'removing', 'remove_failed', 'offline'];
// Clients from before this app (imported) often shared a certificate with others, so for them it is a new one.
export const needsCertificate = (item) => (item.imported || !HAD_WEBSITE.includes(item.status)) && !item.hasCertificate;
const isWaiting = (item) => needsCertificate(item) && !HAD_WEBSITE.includes(item.status);

// The client app recognises a client by its address without dots, so two addresses must also differ without them.
const withoutDots = (host) => host.replaceAll('.', '');

// The client app stores "domain=Name,Mobile;..." so these would corrupt its settings.
const BAD_NAME = /[,;=|"'`$\\<>#]/;
const MOBILE = /^[6-9]\d{9}$/;
/** Clients from before this app do not always have a usable admin in the client app settings. */
export const whyNotCreatable = (item) => (item.clientName && !BAD_NAME.test(item.clientName) && MOBILE.test(item.mobile)
  ? null : `The admin of ${item.host} (name and mobile number) is not known or not valid, so it cannot be created here.`);

const clean = (value) => String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, 300);

/** Same rule as the client app: 10 digits, with an optional 0 or 91 in front. */
export function normalizeMobile(value) {
  const digits = clean(value).replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  return digits;
}

/** Also accepts 5/1/2027 and 5.1.2027. The day always comes first. */
const normalizeDay = (value) => clean(value).replace(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/, (all, day, month, year) => (
  `${day.padStart(2, '0')}-${month.padStart(2, '0')}-${year}`));

/** 31-01-2027 becomes 2027-01-31, as it is stored. Gives null for a day that does not exist. */
function storedDay(text) {
  const [, day, month, year] = /^(\d\d)-(\d\d)-(20\d\d)$/.exec(text) ?? [];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCDate() === Number(day) && date.getUTCMonth() === month - 1 ? `${year}-${month}-${day}` : null;
}

const readName = (value) => {
  const name = clean(value);
  return name.length > MAX_NAME ? { error: NAME_TOO_LONG } : { value: name || null };
};
function readDay(value) {
  const text = normalizeDay(value);
  const day = text ? storedDay(text) : null;
  return text && !day ? { error: BAD_DAY } : { value: day };
}
const asIs = (value) => value;

/** What can be changed after saving. These are only for our own overview: the client app does not get them. */
export const DETAILS = {
  verticalName: { label: 'Vertical name', action: 'clients.vertical_changed', read: readName, show: asIs },
  iseName: { label: 'ISE name', action: 'clients.ise_changed', read: readName, show: asIs },
  receivedDate: { label: 'Received date', action: 'clients.received_date_changed', read: readDay, show: (day) => day.split('-').reverse().join('-') },
};

/** People may type the full address; keep only the part in front of the main domain. */
function normalizeSubdomain(value, mainDomain) {
  let name = clean(value).toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '');
  if (mainDomain && name.endsWith(`.${mainDomain}`)) name = name.slice(0, -mainDomain.length - 1);
  return name;
}

/** Asks for a secure connection, because a stuck web server can still accept plain ones. */
function answersHttps(ip, port) {
  return new Promise((resolve) => {
    const socket = tls.connect({ host: ip, port, rejectUnauthorized: false });
    const done = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(5000, () => done(false));
    socket.once('secureConnect', () => done(true));
    // Refusing the secure connection is an answer too, for example when no website has a certificate yet.
    socket.once('error', (error) => done(String(error.code).startsWith('ERR_SSL')));
  });
}

/** Waits for a real answer, for the same reason. Which answer does not matter. */
function answersHttp(ip, port) {
  return new Promise((resolve) => {
    const request = http.get({ host: ip, port, agent: false, timeout: 5000 }, (response) => {
      response.destroy();
      resolve(true);
    });
    request.on('timeout', () => request.destroy(new Error('no answer')));
    request.on('error', () => resolve(false));
  });
}

/** Without any client website, a server has no certificate and Nginx does not open the HTTPS port. */
export async function canConnect(ip, { https = 443, http: plain = 80 } = {}) {
  return (await Promise.all([answersHttps(ip, https), answersHttp(ip, plain)])).includes(true);
}

function normalizeRow(row, defaults) {
  const mainDomain = clean(row?.mainDomain || defaults.mainDomain).toLowerCase();
  return {
    clientName: clean(row?.clientName),
    verticalName: clean(row?.verticalName),
    iseName: clean(row?.iseName),
    receivedDate: normalizeDay(row?.receivedDate),
    mobile: normalizeMobile(row?.mobile),
    subdomain: normalizeSubdomain(row?.subdomain, mainDomain),
    mainDomain,
    server: clean(row?.server || defaults.server).toLowerCase(),
  };
}

/** Returns a function that tells why a name cannot be used, or null when it is free. */
function nameChecker({ inventory, billingRows, saved }) {
  const savedHosts = new Map(saved.map((item) => [item.host, item]));
  const keys = new Set([...savedHosts.keys(), ...inventory.sites.map((site) => site.host)].map(withoutDots));
  return (name, domain) => {
    const host = `${name}.${domain}`;
    if (inventory.namesByDomain.get(domain)?.has(name)) return 'already has a website or DNS record';
    // The client app would give a new client with this name the old client's data.
    if (savedHosts.get(host)?.offlineAt && savedHosts.get(host).hasData !== false) return 'belongs to a client that was taken offline, and its data still exists';
    if (savedHosts.has(host)) return 'is already on the saved list';
    if (billingRows?.has(host)) return 'was used by an earlier client';
    if (keys.has(withoutDots(host))) return 'is too similar to the address of another client';
    return null;
  };
}

/**
 * Gives every row without a main domain or server one of the chosen ones. One main domain is filled
 * after the other, and all its clients go to the chosen server with the fewest websites at that moment.
 * A name that is taken on one main domain goes to the next one where it is free.
 */
export function splitRows(rows, { domains, servers, whyTaken }) {
  const room = new Map(domains.map(({ domain, room: free }) => [domain, free]));
  const load = new Map(servers.map(({ name, subdomains }) => [name.toLowerCase(), subdomains]));
  const serverOf = new Map();
  const used = new Set();
  const isFree = (row, domain) => !whyTaken(row.subdomain, domain) && !used.has(withoutDots(`${row.subdomain}.${domain}`));
  const reserve = (row, domain) => {
    used.add(withoutDots(`${row.subdomain}.${domain}`));
    if (room.has(domain)) room.set(domain, room.get(domain) - 1);
  };
  const leastLoaded = () => [...load].reduce((a, b) => (!a || b[1] < a[1] ? b : a), null)?.[0] ?? '';

  rows.filter((row) => row.mainDomain).forEach((row) => reserve(row, row.mainDomain));
  return rows.map((row) => {
    let { mainDomain, server } = row;
    if (!mainDomain) {
      const open = [...room].filter(([, free]) => free > 0).map(([domain]) => domain);
      mainDomain = open.find((domain) => isFree(row, domain)) ?? open[0] ?? '';
      if (mainDomain) reserve(row, mainDomain);
    }
    if (!server && mainDomain) {
      if (!serverOf.has(mainDomain)) serverOf.set(mainDomain, leastLoaded());
      server = serverOf.get(mainDomain);
    }
    if (load.has(server)) load.set(server, load.get(server) + 1);
    return { ...row, mainDomain, server };
  });
}

export async function checkRows(input, { inventory, billingRows, saved, probe, certificates = [] }) {
  const rows = input.rows.map((row) => normalizeRow(row, input));
  const domains = new Map(inventory.domains.map((item) => [item.domain, item]));
  const servers = new Map(inventory.servers.filter(isClientServer).map((item) => [item.name.toLowerCase(), item]));
  const whyTaken = nameChecker({ inventory, billingRows, saved });

  const wanted = [...new Set(rows.map((row) => row.server))].filter((name) => servers.has(name));
  const reachable = new Map(await Promise.all(wanted.map(async (name) => {
    const ip = servers.get(name).ips[0];
    return [name, Boolean(ip) && (await probe(ip, name))];
  })));


  const hostsInFile = new Set(rows.map((row) => `${row.subdomain}.${row.mainDomain}`));
  const suggested = new Set();
  const suggest = (name, domain) => {
    const base = name.slice(0, 55).replace(/-+$/, '');
    const options = [`${base}online`, `${base}app`, ...Array.from({ length: 30 }, (_, index) => `${base}${index + 1}`)];
    const free = options.filter((option) => {
      const host = `${option}.${domain}`;
      return SUBDOMAIN.test(option) && !whyTaken(option, domain) && !hostsInFile.has(host) && !suggested.has(host);
    }).slice(0, 3);
    free.forEach((option) => suggested.add(`${option}.${domain}`));
    return free;
  };

  const seen = new Set();
  const checked = rows.map((row) => {
    const errors = {};
    let suggestions = [];

    if (!row.clientName) errors.clientName = 'Enter the client name';
    else if (row.clientName.length > 100) errors.clientName = 'Use 100 characters or fewer';
    else if (BAD_NAME.test(row.clientName)) errors.clientName = 'Remove special characters such as , ; = or quotes';

    if (row.verticalName.length > MAX_NAME) errors.verticalName = NAME_TOO_LONG;
    if (row.iseName.length > MAX_NAME) errors.iseName = NAME_TOO_LONG;
    if (row.receivedDate && !storedDay(row.receivedDate)) errors.receivedDate = BAD_DAY;

    if (!MOBILE.test(row.mobile)) errors.mobile = 'Enter a 10-digit Indian mobile number';

    const domain = domains.get(row.mainDomain);
    if (!row.mainDomain) errors.mainDomain = 'Choose a main domain';
    else if (!domain) errors.mainDomain = 'This main domain is not in the Hostinger account';
    else if (domain.status !== 'active') errors.mainDomain = 'This main domain is not active';
    else if (domain.dnsError) errors.mainDomain = 'The DNS of this main domain could not be read';

    const server = servers.get(row.server);
    if (!row.server) errors.server = 'Choose a server';
    else if (!server) errors.server = 'This is not a client server in the Hostinger account';
    else if (server.state !== 'running') errors.server = 'This server is not running';
    else if (!reachable.get(row.server)) errors.server = 'This server is not answering website requests';

    const host = `${row.subdomain}.${row.mainDomain}`;
    if (!row.subdomain) errors.subdomain = 'Enter a subdomain name';
    else if (!SUBDOMAIN.test(row.subdomain)) errors.subdomain = 'Use only letters, numbers and hyphens, with no spaces or dots';
    else if (RESERVED.has(row.subdomain)) errors.subdomain = 'This name is reserved. Enter another name';
    else if (!errors.mainDomain) {
      const reason = seen.has(withoutDots(host)) ? 'is used twice in this list' : whyTaken(row.subdomain, row.mainDomain);
      if (reason) {
        errors.subdomain = `"${row.subdomain}" ${reason}. Enter a new name or add something to it`;
        suggestions = suggest(row.subdomain, row.mainDomain);
      }
      seen.add(withoutDots(host));
    }

    return { ...row, server: server?.name ?? row.server, host, errors, suggestions };
  });

  const warnings = [];
  for (const { domain, left } of certificates) {
    const waiting = saved.filter((item) => item.mainDomain === domain && isWaiting(item)).length;
    const added = rows.filter((row) => row.mainDomain === domain).length;
    if (waiting + added > left) {
      warnings.push(`${domain}: ${left} new SSL certificates are possible now, but ${waiting + added} are needed${waiting ? ` (${added} in this list, ${waiting} already saved)` : ''}. Choose another main domain for ${waiting + added - left} of them, or create those later: one more becomes possible about every 3.5 hours.`);
    }
  }
  if (!billingRows) warnings.push('Billing is not connected, so names used by earlier clients cannot be detected.');

  return { rows: checked, warnings, ready: checked.every((row) => !Object.keys(row.errors).length) };
}

export function createOnboarding({ overview, store, certificates, probe = canConnect, servers: known = targets, canCreate = (name) => canCreateOn(known[name]) }) {
  let queue = Promise.resolve();
  // One change at a time, so two people cannot save the same name together.
  const exclusive = (task) => {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  };

  const reject = (message) => { throw Object.assign(new Error(message), { status: 400, expose: true }); };
  function readList(body) {
    if (!Array.isArray(body?.rows) || !body.rows.length) reject('The list has no clients.');
    if (body.rows.length > MAX_ROWS) reject(`Upload at most ${MAX_ROWS} clients at a time.`);
    return body.rows.map((row) => normalizeRow(row, body));
  }
  const usageOf = (domains) => Promise.all(certificates ? domains.map((domain) => certificates.usage(domain)) : []);

  async function run(body, { reread = false } = {}) {
    const wanted = [...new Set(readList(body).map((row) => row.mainDomain))];
    const current = await overview.snapshot({ freshDomains: reread ? wanted : [] });
    const usage = await usageOf(wanted.filter((domain) => current.inventory.domains.some((item) => item.domain === domain)));
    return checkRows(body, { ...current, saved: store.list(), probe, certificates: usage });
  }

  /** Places the clients on the chosen main domains and servers, then checks the result like any other list. */
  async function split(body) {
    const rows = readList(body);
    const names = (list) => (Array.isArray(list) ? new Set(list.map((name) => clean(name).toLowerCase())) : new Set());
    const [wantedDomains, wantedServers] = [names(body.domains), names(body.servers)];
    const current = await overview.snapshot();
    const saved = store.list();
    const domains = current.inventory.domains.filter((item) => wantedDomains.has(item.domain) && item.status === 'active' && !item.dnsError);
    const servers = current.inventory.servers.filter((item) => canCreate(item.name) && wantedServers.has(item.name.toLowerCase()));
    if (!domains.length && rows.some((row) => !row.mainDomain)) reject('Choose at least one main domain.');
    if (!servers.length && rows.some((row) => !row.server)) reject('Choose at least one server that has our SSH key and is set up for Create.');

    const answers = await Promise.all(servers.map((item) => item.state === 'running' && Boolean(item.ips[0]) && probe(item.ips[0], item.name.toLowerCase())));
    const working = servers.filter((item, index) => answers[index]);
    const silent = servers.filter((item, index) => !answers[index]).map((item) => item.name);
    if (servers.length && !working.length) reject(`${silent.join(', ')} ${silent.length === 1 ? 'is' : 'are'} not answering website requests. Choose another server.`);

    const usage = await usageOf(domains.map((item) => item.domain));
    const waiting = (domain) => saved.filter((item) => item.mainDomain === domain && isWaiting(item)).length;
    const placed = splitRows(rows, {
      servers: working,
      domains: domains.map(({ domain }) => ({ domain, room: (usage.find((item) => item.domain === domain)?.left ?? 0) - waiting(domain) })),
      whyTaken: nameChecker({ ...current, saved }),
    });
    const result = await run({ rows: placed });
    const left = placed.filter((row) => !row.mainDomain).length;
    return {
      ...result,
      warnings: [
        ...(left ? [`${left} of ${placed.length} clients do not fit, because the chosen main domains have no more SSL certificates now. Choose more main domains and split again, or save the ready ones and add the rest later.`] : []),
        ...(silent.length ? [`${silent.join(', ')} not used, because it is not answering website requests.`] : []),
        ...result.warnings,
      ],
    };
  }

  const conflict = (message) => Object.assign(new Error(message), { status: 409, expose: true });
  const isBusy = () => store.hasStatus(BUSY);

  /** Marks the clients that have no reason against it and returns them as they were, with the reasons of the others. */
  async function start(ids, whyNot, fieldsOf, added = []) {
    if (isBusy()) throw conflict('Other clients are being created or taken offline. Wait until they are finished.');
    const wanted = new Set(ids);
    const items = [];
    const skipped = [];
    for (const item of [...store.list().filter((entry) => wanted.has(entry.id)), ...added]) {
      const reason = whyNot(item);
      if (reason) skipped.push({ host: item.host, reason });
      else items.push(item);
    }
    if (!items.length) throw conflict(`${[...new Set(skipped.map((item) => item.reason))].join(' ')} Nothing was changed.`);
    store.change(items.map((item) => item.id), fieldsOf, added.filter((item) => items.includes(item)));
    return { items: items.map((item) => ({ ...item, ...fieldsOf(item) })), skipped };
  }
  // How a client was before it got into a queue.
  const idle = (item) => (item.offlineAt ? 'offline' : 'waiting');

  // An older website that was only put on the list to take it offline, and was not touched yet.
  const untouched = (item) => item.before === 'imported' && !item.removalStarted;

  function recovered(item) {
    if (item.status === 'removing') {
      if (untouched(item)) return null;
      return item.removalStarted
        ? { status: 'remove_failed', error: 'The app was restarted while this client was being taken offline. Try again to finish it.' }
        : { status: item.before, before: undefined };
    }
    if (item.status === 'queued' && !item.dnsStarted) return { status: idle(item) };
    return { status: 'failed', error: 'The app was restarted while this client was being created. Try again to finish it.' };
  }

  return {
    async overview() {
      const { inventory } = await overview.snapshot({ withBilling: false });
      const saved = store.list();
      const waiting = Map.groupBy(saved.filter(isWaiting), (item) => item.mainDomain);
      return {
        saved,
        servers: inventory.servers.filter(isClientServer).map(({ name, subdomains }) => ({ name, subdomains, canCreate: canCreate(name), canRemove: name in known })),
        keep: Object.values(known).flatMap((target) => target.keep ?? []),
        domains: inventory.domains
          .filter((item) => item.status === 'active' && !item.dnsError)
          .map(({ domain, subdomains }) => ({ domain, subdomains, waiting: waiting.get(domain)?.length ?? 0 })),
      };
    },
    find: (id) => store.find(id),
    isCreating: () => store.hasStatus(CREATING),
    isBusyOn: (server) => store.hasStatus(BUSY, server),
    check: (body) => run(body),
    split,
    /** batch joins clients that were saved from the same upload. */
    confirm: (body, user) => exclusive(async () => {
      // Read these domains again: a name may have been taken since the list was checked.
      const result = await run(body, { reread: true });
      if (!result.ready) return { ...result, saved: false };
      const savedAt = new Date().toISOString();
      const batch = typeof body.batch === 'string' && store.hasBatch(body.batch) ? body.batch : randomUUID();
      const items = result.rows.map(({ errors, suggestions, ...row }) => ({ id: randomUUID(), batch, ...row, verticalName: row.verticalName || null, iseName: row.iseName || null, receivedDate: storedDay(row.receivedDate), status: 'waiting', savedAt, savedBy: user?.username }));
      store.add(items);
      return { saved: true, batch, count: items.length, hosts: items.map((item) => item.host) };
    }),
    /** ids can be one id or a list of them. */
    update: (ids, fields) => exclusive(() => store.change([ids].flat(), () => fields)),
    /** Gives one of the DETAILS the same value for these clients; an empty value removes it. Returns the clients that changed, as they were. */
    setDetail: (body) => exclusive(() => {
      const field = String(body?.field);
      if (!Object.hasOwn(DETAILS, field)) reject('This field cannot be changed.');
      const { value, error } = DETAILS[field].read(body.value);
      if (error) reject(`${error}.`);
      const wanted = new Set(Array.isArray(body.ids) ? body.ids.map(String) : []);
      const items = store.list().filter((item) => wanted.has(item.id));
      if (!items.length) throw Object.assign(new Error('These clients are not on the saved list'), { status: 404, expose: true });
      const changed = items.filter((item) => item[field] !== value);
      store.change(changed.map((item) => item.id), () => ({ [field]: value }));
      return { field, value, changed };
    }),
    /**
     * Puts the clients in the queue, except those with a reason not to. One run at a time,
     * because each run restarts the client app of its servers once.
     */
    begin: (ids, whyNot) => exclusive(() => start(ids, (item) => {
      if (item.status === 'created') return 'This client is already created.';
      if (item.status === 'remove_failed') return 'Finish taking this client offline first.';
      return whyNot(item);
    }, () => ({ status: 'queued', step: 0, error: null }))),
    /**
     * The same for taking clients offline. Unfinished ones can be taken offline too, to clean up their parts.
     * sites are websites that were made before this app; they are put on the list.
     */
    beginRemoval: (ids, whyNot, sites = [], user = null) => exclusive(() => start(ids, (item) => {
      const possible = ['imported', 'created', 'remove_failed'].includes(item.status) || (item.status === 'failed' && item.dnsStarted);
      return possible ? whyNot(item) : 'This client has no website to take offline.';
    }, (item) => ({ status: 'removing', step: null, error: null, before: item.before ?? item.status }), sites
      .filter((site) => !store.hasHost(site.host))
      .map((site) => ({ id: randomUUID(), clientName: '', mobile: '', ...site, imported: true, status: 'imported', savedAt: new Date().toISOString(), savedBy: user?.username })))),
    /** Puts clients that were not begun yet back to how they were before the queue. */
    release: (ids) => exclusive(() => store.change(ids, (item) => {
      if (item.status === 'removing' && untouched(item)) return null;
      if (item.status === 'removing') return item.removalStarted ? { status: 'remove_failed', error: 'Not finished yet. Try again.' } : { status: item.before, before: undefined };
      return item.dnsStarted
        ? { status: 'failed', error: 'Stopped before this client was finished. Try again to finish it.' }
        : { status: idle(item) };
    })),
    /** Work that was running when the app stopped is not running any more. */
    recover: () => exclusive(() => store.change(store.list().filter((item) => BUSY.includes(item.status)).map((item) => item.id), recovered)),
    remove: (id) => exclusive(() => {
      const removed = store.find(id);
      const free = removed?.imported && (removed.status === 'offline' ? removed.hasData === false : removed.status === 'remove_failed' && untouched(removed));
      if (removed?.offlineAt && !free) throw conflict('The data of this client still exists, so its name must stay reserved.');
      if (removed && !free && (removed.dnsStarted || HAD_WEBSITE.includes(removed.status) || BUSY.includes(removed.status))) {
        throw conflict('Parts of this client already exist or are being created, so it cannot be removed from the list.');
      }
      if (removed) store.remove(id);
      return removed;
    }),
  };
}
