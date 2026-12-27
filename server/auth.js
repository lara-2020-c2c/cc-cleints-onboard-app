import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { hashPassword, refuse, verifyPassword } from './users.js';

const COOKIE = 'cc_onboard_session';
const SESSION_MS = 8 * 60 * 60 * 1000;

const sha256 = (value) => createHash('sha256').update(String(value ?? '')).digest();

/** setupCode is shown in the server log, so only someone with server access can create the first admin. */
export function createAuth({ db, users, audit, secure, setupCode }) {
  const cookieOptions = { httpOnly: true, sameSite: 'strict', secure, path: '/' };
  const findSession = db.prepare(`
    SELECT users.* FROM sessions JOIN users ON users.id = sessions.user_id
    WHERE sessions.token_hash = ? AND sessions.expires_at > ? AND users.active = 1`);
  // Checked for unknown usernames too, so the response time does not reveal which ones exist.
  const placeholder = hashPassword(randomBytes(16).toString('hex'));

  const tokenHash = (req) => {
    const match = new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]{64})(?:;|$)`).exec(req.headers.cookie || '');
    return match && sha256(match[1]).toString('hex');
  };
  const currentUser = (req) => {
    const hash = tokenHash(req);
    return hash ? findSession.get(hash, Date.now()) : undefined;
  };
  const describe = (user) => ({ ...users.present(user), permissions: users.permissions(user.role) });

  function startSession(res, user) {
    const token = randomBytes(32).toString('hex');
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
    db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(sha256(token).toString('hex'), user.id, Date.now() + SESSION_MS);
    db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(new Date().toISOString(), user.id);
    res.cookie(COOKIE, token, { ...cookieOptions, maxAge: SESSION_MS });
  }

  return {
    session(req, res) {
      const user = currentUser(req);
      res.json({ setupNeeded: users.isEmpty(), user: user ? describe(user) : null });
    },

    async setup(req, res) {
      if (!users.isEmpty()) throw refuse(409, 'The first admin already exists. Sign in instead');
      if (!setupCode || !timingSafeEqual(sha256(String(req.body?.code ?? '').trim()), sha256(setupCode))) throw refuse(400, 'The setup code is wrong');
      const user = await users.createFirstAdmin(req.body);
      startSession(res, user);
      res.status(201).json({ user: describe(user) });
    },

    async login(req, res) {
      const found = users.byUsername(req.body?.username);
      const correct = await verifyPassword(req.body?.password, found?.password_hash ?? (await placeholder));
      // Read again: the account may have been turned off or reset during the check.
      const user = found && users.byUsername(found.username);
      if (!correct || !user?.active || user.password_hash !== found.password_hash) {
        // The typed name is not logged: people sometimes type their password there by mistake.
        audit.record(found, 'signin.failed', found ? (found.active ? 'Wrong password' : 'Account is turned off') : 'Unknown username');
        throw refuse(401, 'Wrong username or password');
      }
      startSession(res, user);
      audit.record(user, 'signin.success', 'Signed in');
      res.json({ user: describe(user) });
    },

    logout(req, res) {
      const user = currentUser(req);
      if (user) {
        db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash(req));
        audit.record(user, 'signin.signed_out', 'Signed out');
      }
      res.clearCookie(COOKIE, cookieOptions);
      res.json({ ok: true });
    },

    async changePassword(req, res) {
      await users.changeOwnPassword(req.user.id, req.body?.current, req.body?.next);
      // Other devices are signed out; this one continues.
      startSession(res, req.user);
      res.json({ ok: true });
    },

    requireSignIn(req, res, next) {
      req.user = currentUser(req);
      if (!req.user) return res.status(401).json({ error: 'Please sign in' });
      return next();
    },

    requireOwnPassword(req, res, next) {
      if (req.user.must_change_password) return res.status(403).json({ error: 'Choose your own password first' });
      return next();
    },

    allow: (permission) => (req, res, next) => {
      if (users.permissions(req.user.role).includes(permission)) return next();
      audit.record(req.user, 'signin.refused', `Tried something their role does not allow (${permission})`);
      return res.status(403).json({ error: 'Your role does not allow this' });
    },
  };
}
