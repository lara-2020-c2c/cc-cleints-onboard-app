// Names that belong to mail and hosting tools, not to clients.
const SYSTEM_NAMES = new Set([
  '*', 'mail', 'ftp', 'smtp', 'imap', 'pop', 'pop3', 'webmail',
  'autodiscover', 'autoconfig', 'cpanel', 'whm', 'ns1', 'ns2',
]);

const stripDot = (value) => String(value || '').trim().toLowerCase().replace(/\.$/, '');

/** Returns the name relative to its zone; '' is the main domain itself. */
function relativeName(name, domain) {
  const clean = stripDot(name);
  if (clean === '@' || clean === domain || clean === '') return '';
  return clean.endsWith(`.${domain}`) ? clean.slice(0, -domain.length - 1) : clean;
}

function readAddresses(zoneRecords, domain) {
  const direct = new Map();
  const aliases = new Map();
  for (const set of zoneRecords) {
    if (set.type !== 'A' && set.type !== 'CNAME') continue;
    const name = relativeName(set.name, domain);
    for (const record of set.records || []) {
      if (record.is_disabled) continue;
      if (set.type === 'A') direct.set(name, [...(direct.get(name) || []), record.content.trim()]);
      else aliases.set(name, stripDot(record.content));
    }
  }

  const resolve = (name, depth = 0) => {
    if (direct.has(name)) return direct.get(name);
    const target = aliases.get(name);
    if (!target || depth > 5) return [];
    if (target !== domain && !target.endsWith(`.${domain}`)) return [];
    return resolve(relativeName(target, domain), depth + 1);
  };

  return new Map([...new Set([...direct.keys(), ...aliases.keys()])].map((name) => [name, resolve(name)]));
}

function sitesInZone(domain, zoneRecords, serverByIp) {
  const addresses = readAddresses(zoneRecords, domain);
  const names = new Set([...addresses.keys()].map((name) => (name === 'www' ? '' : name.replace(/^www\./, ''))));

  const sites = [];
  for (const name of names) {
    if (SYSTEM_NAMES.has(name) || name.includes('_')) continue;
    const main = addresses.get(name) || [];
    const www = addresses.get(name ? `www.${name}` : 'www') || [];
    const ip = main[0] || www[0];
    if (!ip) continue;

    const warnings = [];
    if (!main.length) warnings.push('Only the www address exists');
    else if (!www.length) warnings.push('The www address is missing');
    else if (!www.some((address) => main.includes(address))) warnings.push('The www address points to a different server');
    if (new Set(main).size > 1) warnings.push('Points to more than one IP address');

    sites.push({
      host: name ? `${name}.${domain}` : domain,
      parentDomain: domain,
      type: name ? 'subdomain' : 'main',
      ip,
      serverId: serverByIp.get(ip)?.id ?? null,
      serverName: serverByIp.get(ip)?.name ?? null,
      warnings,
    });
  }
  return sites;
}

/** Every name with any DNS record at all, so a new client can never overwrite one. */
function namesInZone(domain, zoneRecords) {
  return new Set(zoneRecords.map((set) => relativeName(set.name, domain).replace(/^www\./, '')));
}

/** One row per DNS value, for showing a zone as it is. */
export function listRecords(domain, zoneRecords, servers) {
  const serverByIp = new Map(servers.flatMap((server) => server.ips.map((ip) => [ip, server.name])));
  return zoneRecords.flatMap((set) => {
    const name = relativeName(set.name, domain);
    return (set.records || []).map((record) => ({
      type: set.type,
      host: name ? `${name}.${domain}` : domain,
      value: record.content,
      ttl: set.ttl ?? null,
      disabled: Boolean(record.is_disabled),
      serverName: serverByIp.get(String(record.content).trim()) ?? null,
    }));
  }).sort((a, b) => a.type.localeCompare(b.type) || a.host.localeCompare(b.host));
}

/** Turns raw Hostinger responses into the rows the dashboard shows. */
export function buildInventory({ vms, subscriptions, portfolio, zones }) {
  const subscriptionById = new Map(subscriptions.map((item) => [item.id, item]));
  const servers = vms.map((vm) => {
    const subscription = subscriptionById.get(vm.subscription_id);
    return {
      id: vm.id,
      name: vm.hostname,
      plan: vm.plan,
      state: vm.state,
      ips: (vm.ipv4 || []).map((item) => item.address),
      cpus: vm.cpus,
      memoryMb: vm.memory,
      diskMb: vm.disk,
      autoRenew: subscription ? subscription.is_auto_renewed : null,
      paidUntil: subscription?.expires_at ?? subscription?.next_billing_at ?? null,
    };
  });
  const serverByIp = new Map(servers.flatMap((server) => server.ips.map((ip) => [ip, server])));

  const sites = portfolio
    .flatMap(({ domain }) => sitesInZone(domain.toLowerCase(), zones[domain]?.records || [], serverByIp))
    .sort((a, b) => a.host.localeCompare(b.host));

  const count = (match) => sites.filter(match).length;
  const domains = portfolio
    .map((item) => {
      const domain = item.domain.toLowerCase();
      const root = sites.find((site) => site.host === domain);
      return {
        domain,
        status: item.status,
        expiresAt: item.expires_at,
        ip: root?.ip ?? null,
        serverName: root?.serverName ?? null,
        subdomains: count((site) => site.parentDomain === domain && site.type === 'subdomain'),
        dnsError: zones[item.domain]?.error ?? null,
      };
    })
    .sort((a, b) => a.domain.localeCompare(b.domain));

  return {
    servers: servers.map((server) => ({
      ...server,
      subdomains: count((site) => site.serverId === server.id && site.type === 'subdomain'),
      mainDomains: count((site) => site.serverId === server.id && site.type === 'main'),
    })),
    domains,
    sites,
    namesByDomain: new Map(
      portfolio.map(({ domain }) => [domain.toLowerCase(), namesInZone(domain.toLowerCase(), zones[domain]?.records || [])]),
    ),
  };
}
