import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.js';
import { createAudit } from '../server/audit.js';
import { createAuth } from '../server/auth.js';
import { openDatabase } from '../server/db.js';
import { createUsers } from '../server/users.js';

const ADMIN = { username: 'owner', fullName: 'Test Owner', password: 'first-secret-phrase' };
const MEMBER = { username: 'helper', fullName: 'Test Helper', password: 'given-by-an-admin', role: 'user' };

async function start(t) {
  const db = openDatabase(':memory:');
  const audit = createAudit(db);
  const users = createUsers({ db, audit });
  const auth = createAuth({ db, users, audit, secure: false, setupCode: 'the-setup-code' });
  const overview = {
    read: async () => ({ hostinger: { status: 'connected' }, sites: [] }),
    hasSite: () => false,
  };
  const onboarding = {
    overview: async () => ({ saved: [] }),
    check: async (body) => ({ rows: body.rows.map(() => ({ errors: {} })) }),
    confirm: async () => ({ saved: true, count: 1, hosts: ['abc.example.com'] }),
    setDetail: async ({ field, value }) => ({ field, value, changed: [{ host: 'abc.example.com', verticalName: null, receivedDate: '2027-01-05' }] }),
    remove: async (id) => (id === 'known' ? { host: 'abc.example.com' } : undefined),
  };
  const server = createApp({ auth, users, audit, overview, onboarding }).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); db.close(); });

  const client = () => {
    let cookie = '';
    return async (method, path, body, address = '192.0.2.10') => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
        method,
        headers: { cookie, 'X-Forwarded-For': address, ...(body && { 'Content-Type': 'application/json' }) },
        body: body && JSON.stringify(body),
      });
      const set = response.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0];
      return { status: response.status, body: await response.json(), set };
    };
  };
  return { client, db, audit };
}

async function withMember(t) {
  const app = await start(t);
  const admin = app.client();
  await admin('POST', '/setup', { ...ADMIN, code: 'the-setup-code' });
  const { body } = await admin('POST', '/users', MEMBER);
  const member = app.client();
  await member('POST', '/login', MEMBER);
  await member('POST', '/password', { current: MEMBER.password, next: 'my-very-own-phrase' });
  return { ...app, admin, member, memberId: body.id };
}

// Password hashing is slow on purpose, so run a few of these together.
describe('users, roles and audit log', { concurrency: 4 }, () => {
  test('the first admin needs the setup code, and setup works only once', async (t) => {
    const { client } = await start(t);
    const visitor = client();
    assert.deepEqual((await visitor('GET', '/session')).body, { setupNeeded: true, user: null });
    assert.equal((await visitor('POST', '/setup', { ...ADMIN, code: 'wrong' })).status, 400);
    assert.equal((await visitor('POST', '/setup', ADMIN)).status, 400);
    const done = await visitor('POST', '/setup', { ...ADMIN, code: 'the-setup-code' });
    assert.equal(done.status, 201);
    assert.match(done.set, /HttpOnly; SameSite=Strict/);
    assert.equal((await visitor('GET', '/users')).status, 200);
    assert.equal((await client()('POST', '/setup', { ...ADMIN, username: 'second', code: 'the-setup-code' })).status, 409);
  });

  test('two people cannot both become the first admin', async (t) => {
    const { client } = await start(t);
    const results = await Promise.all(['one-admin', 'two-admin'].map((username) => client()('POST', '/setup', { ...ADMIN, username, code: 'the-setup-code' })));
    assert.deepEqual(results.map((result) => result.status).sort(), [201, 409]);
  });

  test('without a valid session nothing is readable', async (t) => {
    const { client } = await start(t);
    for (const path of ['/overview', '/audit', '/users', '/onboarding', '/domains/example.com', '/ssl?host=x']) {
      assert.equal((await client()('GET', path)).status, 401, path);
    }
  });

  test('passwords are never stored or returned', async (t) => {
    const { admin, db } = await withMember(t);
    const stored = JSON.stringify([db.prepare('SELECT * FROM users').all(), db.prepare('SELECT * FROM audit_log').all(), db.prepare('SELECT * FROM sessions').all()]);
    for (const secret of [ADMIN.password, MEMBER.password, 'my-very-own-phrase']) assert.ok(!stored.includes(secret));
    const { body } = await admin('GET', '/users');
    assert.ok(!JSON.stringify(body).includes('hash'));
  });

  test('a new user must replace the password the admin chose before doing anything', async (t) => {
    const { client } = await start(t);
    const admin = client();
    await admin('POST', '/setup', { ...ADMIN, code: 'the-setup-code' });
    await admin('POST', '/users', MEMBER);
    const member = client();
    assert.equal((await member('POST', '/login', MEMBER)).body.user.mustChangePassword, true);
    assert.equal((await member('GET', '/overview')).status, 403);
    assert.equal((await member('POST', '/password', { current: 'wrong', next: 'my-very-own-phrase' })).status, 400);
    assert.equal((await member('POST', '/password', { current: MEMBER.password, next: MEMBER.password })).status, 400);
    assert.equal((await member('POST', '/password', { current: MEMBER.password, next: 'short' })).status, 400);
    assert.equal((await member('POST', '/password', { current: MEMBER.password, next: 'my-very-own-phrase' })).status, 200);
    assert.equal((await member('GET', '/overview')).status, 200);
  });

  test('a normal user can view and add clients, but not remove them or manage users', async (t) => {
    const { member, memberId, admin } = await withMember(t);
    assert.equal((await member('GET', '/overview')).status, 200);
    assert.equal((await member('GET', '/audit')).status, 200);
    assert.equal((await member('POST', '/onboarding/check', { rows: [{}] })).status, 200);
    assert.equal((await member('POST', '/onboarding/confirm', { rows: [{}] })).status, 201);
    assert.equal((await member('DELETE', '/onboarding/known')).status, 403);
    assert.equal((await member('POST', '/onboarding/create', { ids: ['known'] })).status, 403);
    assert.equal((await member('POST', '/onboarding/stop')).status, 403);
    assert.equal((await member('PATCH', '/onboarding/details', { ids: ['known'], field: 'verticalName', value: 'Ravi' })).status, 403);
    assert.equal((await member('POST', '/onboarding/offline', { ids: ['known'] })).status, 403);
    assert.equal((await member('GET', '/users')).status, 403);
    assert.equal((await member('POST', '/users', { ...MEMBER, username: 'friend', role: 'admin' })).status, 403);
    assert.equal((await member('PATCH', `/users/${memberId}`, { role: 'admin' })).status, 403);
    assert.equal((await member('POST', `/users/${memberId}/password`, { password: 'another-long-phrase' })).status, 403);
    assert.equal((await admin('DELETE', '/onboarding/known')).status, 200);
    assert.deepEqual((await admin('PATCH', '/onboarding/details', { ids: ['known'], field: 'verticalName', value: 'Ravi' })).body, { changed: 1 });
    await admin('PATCH', '/onboarding/details', { ids: ['known'], field: 'receivedDate', value: null });
    const { items } = (await admin('GET', '/audit?area=clients')).body;
    assert.equal(items.find((item) => item.action === 'clients.vertical_changed').details, 'Vertical name changed from none to Ravi: abc.example.com');
    assert.equal(items.find((item) => item.action === 'clients.received_date_changed').details, 'Received date changed from 05-01-2027 to none: abc.example.com');
  });

  test('role changes, turning off and password resets take effect at once', async (t) => {
    const { admin, member, memberId, client } = await withMember(t);
    assert.equal((await admin('PATCH', `/users/${memberId}`, { role: 'admin' })).body.roleLabel, 'Admin');
    assert.equal((await member('GET', '/users')).status, 200);
    await admin('POST', `/users/${memberId}/password`, { password: 'reset-by-the-admin' });
    assert.equal((await member('GET', '/overview')).status, 401);
    assert.equal((await client()('POST', '/login', { username: 'HELPER ', password: 'reset-by-the-admin' })).body.user.mustChangePassword, true);
    await admin('PATCH', `/users/${memberId}`, { active: false });
    assert.equal((await client()('POST', '/login', { username: 'helper', password: 'reset-by-the-admin' })).status, 401);
  });

  test('the last active admin cannot lock everyone out', async (t) => {
    const { admin, memberId } = await withMember(t);
    const ownerId = (await admin('GET', '/users')).body.users.find((user) => user.username === 'owner').id;
    assert.equal((await admin('PATCH', `/users/${ownerId}`, { active: false })).status, 400);
    assert.equal((await admin('PATCH', `/users/${ownerId}`, { role: 'user' })).status, 400);
    await admin('PATCH', `/users/${memberId}`, { role: 'admin' });
    assert.equal((await admin('PATCH', `/users/${ownerId}`, { role: 'user' })).status, 200);
  });

  test('bad user details are refused', async (t) => {
    const { admin } = await withMember(t);
    const add = async (fields) => (await admin('POST', '/users', { ...MEMBER, username: 'another', ...fields })).status;
    assert.equal(await add({ username: 'Helper' }), 409);
    assert.equal(await add({ username: 'a b' }), 400);
    assert.equal(await add({ role: 'owner' }), 400);
    assert.equal(await add({ role: undefined }), 400);
    assert.equal(await add({ fullName: ' ' }), 400);
    assert.equal(await add({ password: 'another-password' }), 400);
    assert.equal(await add({}), 201);
  });

  test('signing out ends the session on the server, not only in the browser', async (t) => {
    const { member, db } = await withMember(t);
    const before = db.prepare('SELECT count(*) AS total FROM sessions').get().total;
    await member('POST', '/logout');
    assert.equal(db.prepare('SELECT count(*) AS total FROM sessions').get().total, before - 1);
  });

  test('the audit log says who did what, and cannot be edited', async (t) => {
    const { admin, member, memberId, client, db } = await withMember(t);
    await member('POST', '/onboarding/confirm', { rows: [{}] });
    await member('DELETE', '/onboarding/known');
    await member('POST', '/refresh');
    await admin('PATCH', `/users/${memberId}`, { role: 'admin' });
    await client()('POST', '/login', { username: 'helper', password: 'wrong' });
    await client()('POST', '/login', { username: 'typed-a-password-here', password: 'x' });

    const { items } = (await member('GET', '/audit')).body;
    const seen = items.map(({ username, action }) => `${username} ${action}`);
    for (const line of [
      'owner users.added', 'helper signin.success', 'helper users.password_changed', 'helper clients.saved',
      'helper signin.refused', 'helper servers.refreshed', 'owner users.changed', 'helper signin.failed', 'null signin.failed',
    ]) assert.ok(seen.includes(line), line);
    assert.match(items.find((item) => item.action === 'clients.saved').details, /abc\.example\.com/);
    assert.match(items.find((item) => item.action === 'users.changed').details, /helper: role changed from User to Admin/);
    assert.ok(!JSON.stringify(items).includes('typed-a-password-here'));

    assert.throws(() => db.prepare('DELETE FROM audit_log').run(), /cannot be changed/);
    assert.throws(() => db.prepare("UPDATE audit_log SET details = ''").run(), /cannot be changed/);
  });

  test('the audit log can be searched, filtered and read page by page', async (t) => {
    const { admin, audit } = await withMember(t);
    for (let index = 0; index < 60; index += 1) audit.record(null, 'clients.saved', `client-${index}.example.com 100%`);
    const first = (await admin('GET', '/audit?area=clients')).body;
    assert.equal(first.items.length, 50);
    assert.equal(first.more, true);
    const second = (await admin('GET', `/audit?area=clients&before=${first.items.at(-1).id}`)).body;
    assert.equal(second.items.length, 10);
    assert.equal(second.more, false);
    assert.equal((await admin('GET', '/audit?search=CLIENT-59')).body.items.length, 1);
    assert.equal((await admin('GET', '/audit?search=%25')).body.items.length, 50);
    assert.ok((await admin('GET', '/audit?area=users')).body.items.every((item) => item.action.startsWith('users.')));
    assert.equal((await admin('GET', '/audit?before=abc&area=%25')).status, 200);
  });

  test('repeated wrong passwords block that username, not everyone', async (t) => {
    const { client } = await withMember(t);
    const visitor = client();
    for (let index = 0; index < 10; index += 1) await visitor('POST', '/login', { username: 'helper', password: 'wrong' });
    assert.equal((await visitor('POST', '/login', { username: 'helper', password: 'my-very-own-phrase' })).status, 429);
    assert.equal((await visitor('POST', '/login', ADMIN)).status, 200);
    // Someone else's failed attempts do not lock the real user out.
    assert.equal((await visitor('POST', '/login', { username: 'helper', password: 'my-very-own-phrase' }, '192.0.2.20')).status, 200);
  });
});
