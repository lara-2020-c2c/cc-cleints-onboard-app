import { readFileSync } from 'node:fs';
import https from 'node:https';
import { canConnect } from './onboarding.js';
import { runOnServer } from './tunnel.js';

const SCRIPT = readFileSync(new URL('./remote.py', import.meta.url), 'utf8').replaceAll('\r\n', '\n');

export const problem = (message) => Object.assign(new Error(message), { expose: true });
export const describe = (error) => (error.expose || error.status ? error.message : `The server could not be reached (${error.code || error.message})`);

/**
 * Returns a function that runs one step of remote.py for some clients. It gives back two maps
 * by web address: the problem of each client that failed, and what the step found out about clients.
 */
export function createRemote({ privateKey, run = runOnServer }) {
  return async function remote(step, items, ip, target, timeoutMs) {
    const { username, hostKey, ...settings } = target;
    const clients = items.map((item) => ({ host: item.host, admin: item.clientName, mobile: item.mobile }));
    // Sent as part of the script: a command line is too short for many clients.
    const input = `SETTINGS = '${Buffer.from(JSON.stringify({ ...settings, ip, clients })).toString('base64')}'\n${SCRIPT}`;
    const output = await run({ host: ip, username, hostKey, privateKey }, `python3 - ${step}`, input, timeoutMs);
    if (/^DONE$/m.test(output)) {
      return {
        failed: new Map([...output.matchAll(/^FAILED (\S+): (.+)$/gm)].map(([, host, message]) => [host, message])),
        known: new Map([...output.matchAll(/^KNOWN (\S+): (\S+)$/gm)].map(([, host, found]) => [host, JSON.parse(Buffer.from(found, 'base64').toString())])),
      };
    }
    const message = /^PROBLEM: (.+)$/m.exec(output)?.[1];
    if (!message) console.error(`Step ${step} on ${ip}:`, output.slice(-1000));
    throw problem(message ?? 'The server gave an unexpected answer');
  };
}

/**
 * Tells whether a server can get new websites. When the last client is gone, Nginx can have no open port at all,
 * which looks the same from outside as a broken server. Then Nginx itself is asked, over SSH.
 */
export function createProbe({ privateKey, targets, run, connects = canConnect }) {
  const remote = createRemote({ privateKey, run });
  return async (ip, name) => {
    if (await connects(ip)) return true;
    if (!targets[name]) return false;
    try {
      await remote('web', [], ip, targets[name], 20_000);
      return true;
    } catch (error) {
      console.error(`${name} does not answer website requests:`, error.message);
      return false;
    }
  };
}

/** Opens the site on the server's address with normal certificate checks. */
export function openSite(host, ip, path) {
  return new Promise((resolve, reject) => {
    const request = https.get({ host: ip, servername: host, path, headers: { Host: host }, agent: false, timeout: 15_000 }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    request.on('timeout', () => request.destroy(new Error('no answer')));
    request.on('error', reject);
  });
}

/** The name of a DNS record without its main domain; '@' is the main domain itself. */
export const plainName = (name, domain) => {
  const plain = name.toLowerCase().replace(/\.$/, '');
  if (!plain || plain === domain) return '@';
  return plain.endsWith(`.${domain}`) ? plain.slice(0, -domain.length - 1) : plain;
};

/** The two DNS names of a client website. */
export const dnsNames = (item) => (item.subdomain ? [item.subdomain, `www.${item.subdomain}`] : ['@', 'www']);

/** All records of one name. A main domain also has records for mail and the like, which are not about its website. */
export const recordsFor = (zone, item, name) => zone.filter((set) => plainName(set.name, item.mainDomain) === name
  && (item.subdomain || ['A', 'AAAA', 'CNAME'].includes(set.type)));
