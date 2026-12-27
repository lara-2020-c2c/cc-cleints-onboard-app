/**
 * Servers where the app may create clients, by their name in Hostinger. A server that is not
 * listed can be looked at, but nothing is ever changed on it. The IP address comes from Hostinger.
 * hostKey is the server's public SSH fingerprint, so a fake server is refused.
 */
const CLIENT_APP = '/var/www/cc-with-multiple-clients-one-databas-b2c';

/** The client app as it is installed on the live client servers. */
const liveServer = (hostKey) => ({
  username: 'root',
  hostKey,
  envFile: `${CLIENT_APP}/backend/.env`,
  webRoot: `${CLIENT_APP}/frontend/dist`,
  port: 3001,
  // Node and PM2 are only installed for root there, so an SSH command does not find them by itself.
  restart: ['env', 'PATH=/root/.nvm/versions/node/v24.14.0/bin:/usr/bin:/bin', 'pm2', 'restart', 'cc-backend'],
});

export const targets = {
  'dec21.clients': liveServer('SHA256:pVBnzbcav2Up4RpXU/x14UtuHI+O8OWeQMXd+QoS4a0'),
  'dec22.clients': liveServer('SHA256:k2tVR0vkGguFlE5E7CyzcAZpetdw0AQ2DSfHPBNSz/E'),
  'dec23.clients': liveServer('SHA256:GYfzjVGQUP5PMxo0eDo/58A2Ph0ZP1Cu1Kx2IurpYhw'),
  'srv1565281.hstgr.cloud': liveServer('SHA256:7OzCjIw7dKyGSA4eKaFkQhLkEU1y4kuYXdQKSDwRIn8'),
  // A test copy of the client app. Its login codes are only written to its log.
  'closedcircuit.in': {
    username: 'root',
    hostKey: 'SHA256:BdEgB4tMhIarvvVzTOP5DBRTsW/zWmNFVY5NAyrB6Js',
    envFile: '/var/www/cc-client-test/backend/.env',
    webRoot: '/var/www/cc-client-test/frontend/dist',
    port: 3001,
    restart: ['systemctl', 'restart', 'cc-client-test'],
  },
};
