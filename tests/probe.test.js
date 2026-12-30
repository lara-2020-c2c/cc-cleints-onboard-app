import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { canConnect } from '../server/onboarding.js';
import { createProbe } from '../server/remote.js';

async function listen(t, server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  return server.address().port;
}

async function closedPort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test('a server without HTTPS websites still counts as answering', async (t) => {
  const plain = await listen(t, http.createServer((req, res) => { res.statusCode = 404; res.end(); }));
  assert.equal(await canConnect('127.0.0.1', { https: await closedPort(), http: plain }), true);
  assert.equal(await canConnect('127.0.0.1', { https: await closedPort(), http: await closedPort() }), false);
});

test('a stuck web server that accepts connections but never answers does not count', async (t) => {
  const open = [];
  const stuck = net.createServer((socket) => { open.push(socket); socket.on('error', () => {}); });
  const port = await listen(t, stuck);
  t.after(() => open.forEach((socket) => socket.destroy()));
  assert.equal(await canConnect('127.0.0.1', { https: port, http: port }), false);
});

test('when both ports are closed, Nginx on the server is asked', async () => {
  const steps = [];
  const probe = (connected, answer) => createProbe({
    targets: { 'one.clients': { username: 'root', hostKey: 'x' } },
    connects: async () => connected,
    run: async (_, command) => {
      steps.push(command);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  });
  assert.equal(await probe(true, 'DONE\n')('192.0.2.1', 'one.clients'), true);
  assert.deepEqual(steps, []);
  assert.equal(await probe(false, 'DONE\n')('192.0.2.1', 'one.clients'), true);
  assert.deepEqual(steps, ['python3 - web']);
  assert.equal(await probe(false, 'PROBLEM: Nginx is not running\n')('192.0.2.1', 'one.clients'), false);
  assert.equal(await probe(false, new Error('no connection'))('192.0.2.1', 'one.clients'), false);
  assert.equal(await probe(false, 'DONE\n')('192.0.2.1', 'unknown.clients'), false);
});
