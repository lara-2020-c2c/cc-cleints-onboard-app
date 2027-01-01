import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { openDatabase } from '../server/db.js';
import { createDeployments } from '../server/deployments.js';

const [OLD, NEW] = ['a'.repeat(40), 'b'.repeat(40)];
const data = (value) => `DATA ${deflateSync(JSON.stringify(value)).toString('base64')}\n`;
const VERSIONS = {
  branches: [{ name: 'main', commits: [NEW, OLD] }, { name: 'dev', commits: [NEW] }],
  commits: {
    [NEW]: { date: '2026-12-25T00:00:00Z', author: 'Sample', subject: 'New things', scripts: ['1.sql', '2.sql'] },
    [OLD]: { date: '2026-12-20T00:00:00Z', author: 'Sample', subject: 'Old things', scripts: ['1.sql'] },
  },
};
const mark = (id, kind, value) => `[[${id}:${kind}:${value}]]\n`;
const result = (id, value) => mark(id, 'result', Buffer.from(JSON.stringify(value)).toString('base64'));
const success = (id) => `${mark(id, 'stage', 'Check:1000')}hello ✓\n${mark(id, 'stage', 'Switch:1005')}switched\n${result(id, { ok: true, message: 'Live' })}`;

/** log gives the complete log of one update. connection can break or cut an answer. */
function setup({ log = success, connection = (chunk) => chunk, status = {}, db = openDatabase(':memory:'), isServerBusy } = {}) {
  const calls = [];
  const audit = [];
  const target = (branches) => ({ username: 'root', hostKey: 'x', deploy: { folder: '/app', branches }, restart: [] });
  const targets = { one: target(['main']), two: target(['main']), trial: target(undefined), broken: { deploy: null, whyNoDeploy: 'Repair it.' }, empty: { deploy: undefined } };
  const deployments = createDeployments({
    db,
    targets,
    isServerBusy,
    repositories: { app: { label: 'App', url: 'git@github.com:x/y.git', scripts: 'sql', readFrom: 'trial' } },
    overview: { snapshot: async () => ({ inventory: { servers: Object.keys(targets).map((name) => ({ name, state: 'running', ips: [name] })) } }) },
    audit: { record: (user, action, details) => audit.push(`${action} ${details}`) },
    sleep: async () => {},
    run: async ({ host }, command, input, timeout, onOutput) => {
      const [, step] = /^python3 - (\w+)/.exec(command) ?? [];
      if (step === 'versions') return data(VERSIONS);
      if (step === 'status') return data({ installed: true, running: true, clients: 3, version: { commit: OLD }, scripts: ['1.sql', '2.sql'], ...status[host] });
      const id = /runs\/([\w-]+)/.exec(command)[1];
      if (command.startsWith('mkdir')) { calls.push(`start ${host}`); return 'STARTED\n'; }
      if (command.startsWith('touch')) { calls.push(`stop ${host}`); return 'ASKED\n'; }
      const from = Number(/tail -c \+(\d+)/.exec(command)[1]) - 1;
      calls.push(`follow ${host}`);
      const chunk = connection(Buffer.from(log(id, host)).subarray(from), calls.length);
      onOutput(chunk.part ?? chunk);
      if (chunk.part) throw new Error('The SSH connection was closed');
      return 'FOLLOWED\n';
    },
  });
  const start = async (fields) => deployments.start({ repository: 'app', branch: 'main', commit: NEW, servers: ['one'], ...fields }, { username: 'boss' });
  return { db, deployments, start, calls, audit };
}

test('servers are updated one after the other, and the log hides the marks', async () => {
  const app = setup();
  await (await app.start({ servers: ['two', 'one'] })).finished;
  assert.deepEqual(app.calls, ['start one', 'follow one', 'start two', 'follow two']);
  const build = app.deployments.find(1);
  assert.equal(build.status, 'success');
  assert.deepEqual(build.servers[0].stages, [{ name: 'Check', at: 1_000_000 }, { name: 'Switch', at: 1_005_000 }]);
  assert.equal(app.deployments.log(1, 'one', 0).text, 'hello ✓\nswitched\n');
  assert.equal(app.deployments.log(1, 'one', 8).text, 'switched\n');
  assert.deepEqual(app.audit.map((line) => line.split(' ')[0]), ['deployments.started', 'deployments.done', 'deployments.done']);
});

test('after a failure the other servers keep their version', async () => {
  const app = setup({ log: (id) => result(id, { ok: false, message: 'The build failed' }) });
  await (await app.start({ servers: ['one', 'two'] })).finished;
  const build = app.deployments.find(1);
  assert.equal(build.status, 'failed');
  assert.deepEqual(build.servers.map((server) => server.status), ['failed', 'skipped']);
  assert.ok(!app.calls.includes('start two'));
});

test('a lost connection continues at the same place, also in the middle of a line or letter', async () => {
  for (const cut of [1, 30, 45, 46, 60]) {
    let broken = false;
    const app = setup({ connection: (chunk) => { if (broken) return chunk; broken = true; return { part: chunk.subarray(0, cut) }; } });
    await (await app.start()).finished;
    assert.equal(app.deployments.find(1).status, 'success');
    assert.equal(app.deployments.log(1, 'one', 0).text, 'hello ✓\nswitched\n');
    assert.deepEqual(app.calls, ['start one', 'follow one', 'follow one']);
  }
});

/** An update that was running when the app stopped: one is at the given stage, two is waiting. */
function addRunning(db, stage = 'Build') {
  db.prepare("INSERT INTO deployments (repository, branch, commit_id, subject, scripts, run_key, status, started_at) VALUES ('app', 'main', ?, 'x', '[]', 'cafe0123', 'running', 'x')").run(NEW);
  const add = db.prepare('INSERT INTO deployment_servers (deployment_id, server, ip, status, stages) VALUES (1, ?, ?, ?, ?)');
  add.run('one', 'one', 'running', JSON.stringify([{ name: stage, at: 1 }]));
  add.run('two', 'two', 'queued', '[]');
}

test('a restart of this app follows the running update and starts nothing twice', async () => {
  const app = setup();
  addRunning(app.db);
  await app.deployments.resume();
  assert.deepEqual(app.calls, ['follow one', 'start two', 'follow two']);
  assert.equal(app.deployments.find(1).status, 'success');
  assert.equal(app.deployments.resume(), null);
});

test('an update that ended without a result is a failure', async () => {
  const app = setup({ log: (id) => mark(id, 'stage', 'Build:1') });
  await (await app.start()).finished;
  assert.match(app.deployments.find(1).servers[0].message, /ended unexpectedly/);
});

test('another update cannot pretend to be this one', async () => {
  const app = setup({ log: () => result('9-other', { ok: true, message: 'Live' }) });
  await (await app.start()).finished;
  assert.equal(app.deployments.find(1).status, 'failed');
});

test('refuses what is not allowed, and then changes nothing', async () => {
  const cases = [
    [{ branch: 'dev' }, {}, /Only main can be deployed there/],
    [{ commit: 'c'.repeat(40) }, {}, /not on this branch/],
    [{ commit: '$(reboot)' }, {}, /not on this branch/],
    [{ repository: 'toString' }, {}, /Choose a repository/],
    [{ servers: [] }, {}, /Choose at least one server/],
    [{ servers: ['one', 'unknown'] }, {}, /Choose at least one server/],
    [{ servers: ['empty'] }, {}, /Choose at least one server/],
    [{ servers: ['broken'] }, {}, /Repair it/],
    [{}, { status: { one: { running: false } } }, /does not answer/],
    [{}, { status: { one: { scripts: ['1.sql'] } } }, /new database scripts/],
    [{}, { isServerBusy: () => true }, /being created or taken offline/],
  ];
  for (const [fields, options, message] of cases) {
    const app = setup(options);
    await assert.rejects(app.start(fields), message);
    assert.deepEqual(app.calls, []);
    assert.equal(app.deployments.list().builds.length, 0);
  }
  await (await setup().start({ branch: 'dev', servers: ['trial'] })).finished;
  const confirmed = setup({ status: { one: { scripts: ['1.sql'] } } });
  assert.deepEqual((await confirmed.start({ scripts: ['2.sql'] })).deployment.scripts, ['2.sql']);
});

test('only one deployment at a time, and its servers are busy', async () => {
  const app = setup();
  const both = await Promise.allSettled([app.start(), app.start({ servers: ['two'] })]);
  assert.deepEqual(both.map((item) => item.status), ['fulfilled', 'rejected']);
  assert.ok(app.deployments.isBusy('one'));
  assert.ok(!app.deployments.isBusy('two'));
  await both[0].value.finished;
  assert.ok(!app.deployments.isBusy('one'));
});

test('stop ends the build, but never a switch, and no other server is started', async () => {
  for (const [stage, stops] of [['Build', true], ['Switch', false]]) {
    const app = setup();
    addRunning(app.db, stage);
    await app.deployments.stop(1, {});
    assert.equal(app.calls.includes('stop one'), stops, stage);
    await app.deployments.resume();
    assert.ok(!app.calls.includes('start two'));
    assert.deepEqual(app.deployments.find(1).servers.map((server) => server.status), ['success', 'skipped']);
    assert.equal(app.deployments.find(1).status, 'stopped');
    await assert.rejects(app.deployments.stop(1, {}), /already finished/);
  }
});
