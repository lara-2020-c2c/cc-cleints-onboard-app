import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);
const SCRYPT = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const USERNAME = /^[a-z0-9][a-z0-9._-]{2,39}$/;
const MIN_PASSWORD = 12;

export const refuse = (status, message) => Object.assign(new Error(message), { status, expose: true });

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, 32, SCRYPT);
  return `${salt.toString('base64')}.${key.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  const [salt, key] = stored.split('.').map((part) => Buffer.from(part, 'base64'));
  return timingSafeEqual(await scryptAsync(String(password ?? ''), salt, 32, SCRYPT), key);
}

function checkPassword(password, username) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) throw refuse(400, `The password must have at least ${MIN_PASSWORD} characters`);
  if (password.length > 200) throw refuse(400, 'The password is too long');
  if (password.toLowerCase().includes(username)) throw refuse(400, 'The password must not contain the username');
}

function checkFullName(value) {
  const name = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (!name || name.length > 100) throw refuse(400, 'Enter a full name of up to 100 characters');
  return name;
}

export function createUsers({ db, audit }) {
  const byId = db.prepare('SELECT * FROM users WHERE id = ?');
  const byUsername = db.prepare('SELECT * FROM users WHERE username = ?');
  const permissionsOf = db.prepare('SELECT permission FROM role_permissions WHERE role = ?');
  const roles = db.prepare('SELECT name, label FROM roles ORDER BY name');
  const otherAdmins = db.prepare(`
    SELECT count(*) AS total FROM users
    WHERE active = 1 AND id <> ? AND role IN (SELECT role FROM role_permissions WHERE permission = 'users.manage')`);
  const insert = db.prepare(`
    INSERT INTO users (username, full_name, password_hash, role, must_change_password, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`);
  const endSessions = db.prepare('DELETE FROM sessions WHERE user_id = ?');

  const isEmpty = () => db.prepare('SELECT count(*) AS total FROM users').get().total === 0;
  const roleLabel = (name) => {
    const role = roles.all().find((item) => item.name === name);
    if (!role) throw refuse(400, 'Choose a role');
    return role.label;
  };
  const find = (id) => {
    const user = byId.get(Number(id) || 0);
    if (!user) throw refuse(404, 'User not found');
    return user;
  };

  /** Everything about a user except the password hash. */
  const present = (user) => ({
    id: user.id,
    username: user.username,
    fullName: user.full_name,
    role: user.role,
    roleLabel: roleLabel(user.role),
    active: Boolean(user.active),
    mustChangePassword: Boolean(user.must_change_password),
    createdAt: user.created_at,
    lastLoginAt: user.last_login_at,
  });

  async function prepare({ username, fullName, password }) {
    const name = String(username ?? '').trim().toLowerCase();
    if (!USERNAME.test(name)) throw refuse(400, 'Use 3 to 40 letters, numbers, dots, hyphens or underscores for the username');
    checkPassword(password, name);
    return { username: name, fullName: checkFullName(fullName), hash: await hashPassword(password) };
  }

  function store({ username, fullName, hash }, role, mustChange) {
    if (byUsername.get(username)) throw refuse(409, 'This username is already used');
    const { lastInsertRowid } = insert.run(username, fullName, hash, role, mustChange ? 1 : 0, new Date().toISOString());
    return byId.get(lastInsertRowid);
  }

  return {
    isEmpty,
    present,
    byUsername: (username) => byUsername.get(String(username ?? '').trim().toLowerCase()),
    permissions: (role) => permissionsOf.all(role).map((row) => row.permission),
    list: () => db.prepare('SELECT * FROM users ORDER BY full_name COLLATE NOCASE').all().map(present),
    roles: () => roles.all().map((role) => ({
      ...role,
      permissions: db.prepare(`
        SELECT p.description FROM permissions p JOIN role_permissions rp ON rp.permission = p.name
        WHERE rp.role = ? ORDER BY p.rowid`).all(role.name).map((row) => row.description),
    })),

    async createFirstAdmin(input) {
      const details = await prepare(input);
      return db.transaction(() => {
        if (!isEmpty()) throw refuse(409, 'The first admin already exists. Sign in instead');
        const user = store(details, 'admin', false);
        audit.record(user, 'users.added', `First admin ${user.username} created`);
        return user;
      });
    },

    async create(actor, input) {
      const label = roleLabel(input?.role);
      const details = await prepare(input);
      return db.transaction(() => {
        // The admin knows this password, so the user must replace it at the first sign-in.
        const user = store(details, input.role, true);
        audit.record(actor, 'users.added', `${user.username} added with role ${label}`);
        return present(user);
      });
    },

    update: (actor, id, input) => db.transaction(() => {
      const user = find(id);
      const fullName = input?.fullName === undefined ? user.full_name : checkFullName(input.fullName);
      const role = input?.role ?? user.role;
      const label = roleLabel(role);
      const active = input?.active === undefined ? Boolean(user.active) : input.active === true;

      const changes = [];
      if (fullName !== user.full_name) changes.push(`name changed from "${user.full_name}" to "${fullName}"`);
      if (role !== user.role) changes.push(`role changed from ${roleLabel(user.role)} to ${label}`);
      if (active !== Boolean(user.active)) changes.push(active ? 'account turned on' : 'account turned off');
      if (!changes.length) return present(user);

      if (user.id === actor.id && !active) throw refuse(400, 'You cannot turn off your own account');
      const staysAdmin = active && permissionsOf.all(role).some((row) => row.permission === 'users.manage');
      const wasAdmin = user.active && permissionsOf.all(user.role).some((row) => row.permission === 'users.manage');
      if (wasAdmin && !staysAdmin && !otherAdmins.get(user.id).total) throw refuse(400, 'This is the last active admin, so it must stay an active admin');

      db.prepare('UPDATE users SET full_name = ?, role = ?, active = ? WHERE id = ?').run(fullName, role, active ? 1 : 0, user.id);
      if (!active) endSessions.run(user.id);
      audit.record(actor, 'users.changed', `${user.username}: ${changes.join(', ')}`);
      return present(byId.get(user.id));
    }),

    async resetPassword(actor, id, password) {
      const user = find(id);
      if (user.id === actor?.id) throw refuse(400, 'Use "Change password" for your own account');
      checkPassword(password, user.username);
      const hash = await hashPassword(password);
      db.transaction(() => {
        db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?').run(hash, user.id);
        endSessions.run(user.id);
        audit.record(actor, 'users.password_reset', `Password of ${user.username} reset${actor ? '' : ' from the server command line'}`);
      });
    },

    async changeOwnPassword(id, current, next) {
      const user = find(id);
      if (!(await verifyPassword(current, user.password_hash))) throw refuse(400, 'The current password is wrong');
      if (current === next) throw refuse(400, 'Choose a password that is different from the current one');
      checkPassword(next, user.username);
      const hash = await hashPassword(next);
      db.transaction(() => {
        const { changes } = db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ? AND password_hash = ?')
          .run(hash, user.id, user.password_hash);
        if (!changes) throw refuse(409, 'The password was changed meanwhile. Sign in again');
        endSessions.run(user.id);
        audit.record(user, 'users.password_changed', `${user.username} changed their own password`);
      });
    },
  };
}
