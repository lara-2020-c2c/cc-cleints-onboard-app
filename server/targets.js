/**
 * Servers where the app may create clients, by their name in Hostinger. A server that is not
 * listed can be looked at, but nothing is ever changed on it. The IP address comes from Hostinger.
 * hostKey is the server's public SSH fingerprint, so a fake server is refused.
 */
const CLIENT_APP = '/var/www/cc-with-multiple-clients-one-databas-b2c';

const NODE = '/root/.nvm/versions/node/v24.14.0/bin';

/** Code that can be deployed. scripts is the folder with database scripts, readFrom the server that asks GitHub for the versions. */
export const repositories = {
  'client-app': {
    label: 'Client app',
    url: 'git@github.com:lara-2020-c2c/cc-with-multiple-clients-one-databas-b2c.git',
    scripts: 'backend/src/migrations',
    readFrom: 'closedcircuit.in',
  },
};

/** The client app as it is installed on the live client servers. */
const liveServer = (hostKey) => ({
  username: 'root',
  hostKey,
  envFile: `${CLIENT_APP}/backend/.env`,
  webRoot: `${CLIENT_APP}/frontend/dist`,
  port: 3001,
  // Node and PM2 are only installed for root there, so an SSH command does not find them by itself.
  restart: ['env', `PATH=${NODE}:/usr/bin:/bin`, 'pm2', 'restart', 'cc-backend'],
  deploy: { folder: CLIENT_APP, nodePath: NODE, branches: ['production_deployment'] },
});

/**
 * create: false means that clients can only be taken offline there.
 * keep lists websites that are never taken offline.
 * deploy: only the listed branches can be deployed; without a list, any branch. null means that
 * the server is shown but not updated, and whyNoDeploy tells why.
 */
export const targets = {
  'dec21.clients': liveServer('SHA256:pVBnzbcav2Up4RpXU/x14UtuHI+O8OWeQMXd+QoS4a0'),
  'dec22.clients': liveServer('SHA256:k2tVR0vkGguFlE5E7CyzcAZpetdw0AQ2DSfHPBNSz/E'),
  'dec23.clients': liveServer('SHA256:GYfzjVGQUP5PMxo0eDo/58A2Ph0ZP1Cu1Kx2IurpYhw'),
  'srv1565281.hstgr.cloud': liveServer('SHA256:7OzCjIw7dKyGSA4eKaFkQhLkEU1y4kuYXdQKSDwRIn8'),
  // Its client app does not start: its database has too many keys. Allow Create when that is repaired.
  'b2c.clients': { ...liveServer('SHA256:JFNnyjPfVPqIvIedM3BJXG3MINW74pTVGzrZ34o6+B0'), create: false, deploy: null, whyNoDeploy: 'Its client app keeps crashing and is months behind. It needs a separate repair first.' },
  // An empty server without the client app. Its websites only exist in DNS.
  'dec2425.clients': { ...liveServer('SHA256:DK5aESY4z42HJ3OkIAr/TKUD1Bz1z+17kCmsu1z7vZQ'), create: false, deploy: undefined },
  // A test copy of the client app. Its login codes are only written to its log.
  'closedcircuit.in': {
    username: 'root',
    hostKey: 'SHA256:BdEgB4tMhIarvvVzTOP5DBRTsW/zWmNFVY5NAyrB6Js',
    envFile: '/var/www/cc-client-test/backend/.env',
    webRoot: '/var/www/cc-client-test/frontend/dist',
    port: 3001,
    restart: ['systemctl', 'restart', 'cc-client-test'],
    // bin holds the Node of its service.
    deploy: { folder: '/var/www/cc-client-test', nodePath: NODE, keep: ['bin'] },
    // This app itself.
    keep: ['onboard.closedcircuit.dev'],
  },
};
