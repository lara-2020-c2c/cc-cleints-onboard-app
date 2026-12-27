import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import net from 'node:net';
import ssh2 from 'ssh2';
import { openTunnel } from '../server/tunnel.js';

const keys = () => ssh2.utils.generateKeyPairSync('ed25519');
const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

async function start(t) {
  const hostKeys = keys();
  const clientKeys = keys();
  const allowed = ssh2.utils.parseKey(clientKeys.public).getPublicSSH();
  const echo = net.createServer((socket) => socket.pipe(socket));
  const echoPort = await listen(echo);
  const ssh = new ssh2.Server({ hostKeys: [hostKeys.private] }, (connection) => {
    connection.on('error', () => {});
    connection.on('authentication', (ctx) => (ctx.method === 'publickey' && ctx.key.data.equals(allowed) ? ctx.accept() : ctx.reject(['publickey'])));
    connection.on('ready', () => connection.on('tcpip', (accept, refuse, info) => {
      if (info.destPort !== echoPort) return refuse();
      const stream = accept();
      return stream.pipe(net.connect(info.destPort, info.destIP)).pipe(stream);
    }));
  });
  const port = await listen(ssh);
  t.after(() => { ssh.close(); echo.close(); });
  const print = createHash('sha256').update(ssh2.utils.parseKey(hostKeys.public).getPublicSSH()).digest('base64').replace(/=+$/, '');
  return { echoPort, settings: { host: '127.0.0.1', port, username: 'x', privateKey: clientKeys.private, hostKey: `SHA256:${print}` } };
}

test('the tunnel carries data to the allowed port', async (t) => {
  const { settings, echoPort } = await start(t);
  const tunnel = await openTunnel(settings, { host: '127.0.0.1', port: echoPort });
  const answer = new Promise((resolve) => tunnel.stream.once('data', resolve));
  tunnel.stream.write('hello');
  assert.equal(String(await answer), 'hello');
  tunnel.close();
});

test('a server with another identity, a wrong key or a refused port gives an error', async (t) => {
  const { settings, echoPort } = await start(t);
  const target = { host: '127.0.0.1', port: echoPort };
  await assert.rejects(openTunnel({ ...settings, hostKey: 'SHA256:other' }, target), /different identity/);
  await assert.rejects(openTunnel({ ...settings, hostKey: '' }, target), /different identity/);
  await assert.rejects(openTunnel({ ...settings, privateKey: keys().private }, target));
  await assert.rejects(openTunnel(settings, { host: '127.0.0.1', port: 1 }));
});
