import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { STEPS } from './create.js';
import { OFFLINE_STEPS } from './offline.js';
import { DETAILS } from './onboarding.js';
import { checkSsl } from './ssl.js';

const WEB_DIR = fileURLToPath(new URL('../web/dist', import.meta.url));

const clients = (count) => `${count} client${count === 1 ? '' : 's'}`;

export function createApp({ auth, users, audit, overview, onboarding, creator, offline, certificates, deployments }) {
  const app = express();
  app.disable('x-powered-by');
  // Nginx in front passes on the visitor's address, so one visitor cannot use up the sign-in attempts of another.
  app.set('trust proxy', 1);
  // HTTPS is added by Nginx in front, so don't force the browser to upgrade plain local requests.
  app.use(helmet({ strictTransportSecurity: false, contentSecurityPolicy: { directives: { upgradeInsecureRequests: null } } }));

  const attempts = {
    windowMs: 15 * 60 * 1000,
    skipSuccessfulRequests: true,
    message: { error: 'Too many attempts. Try again in 15 minutes.' },
  };
  // People in one office can share an address, so the strict limit is per username.
  const limitAddress = rateLimit({ ...attempts, limit: 100 });
  const limitUsername = rateLimit({
    ...attempts,
    limit: 10,
    keyGenerator: (req) => `${ipKeyGenerator(req.ip)}|${String(req.body?.username ?? '').trim().toLowerCase().slice(0, 40)}`,
  });
  const smallBody = express.json({ limit: '2kb' });

  app.get('/api/health', (req, res) => res.json({ ok: true }));
  app.get('/api/session', auth.session);
  app.post('/api/setup', limitAddress, smallBody, auth.setup);
  app.post('/api/login', limitAddress, smallBody, limitUsername, auth.login);
  app.post('/api/logout', auth.logout);

  app.use('/api', auth.requireSignIn);
  app.post('/api/password', limitAddress, smallBody, auth.changePassword);
  app.use('/api', auth.requireOwnPassword);

  app.get('/api/overview', auth.allow('view'), async (req, res) => res.json(await overview.read()));
  app.post('/api/refresh', auth.allow('view'), async (req, res) => {
    const data = await overview.read({ force: true });
    audit.record(req.user, 'servers.refreshed', data.hostinger.status === 'connected' ? 'Hostinger data read again' : 'Reading Hostinger data failed');
    res.json(data);
  });
  app.get('/api/domains/:domain', auth.allow('view'), async (req, res) => {
    const details = await overview.domainDetails(req.params.domain);
    if (!details) return res.status(404).json({ error: 'This main domain is not in the Hostinger account' });
    return res.json(details);
  });
  app.get('/api/ssl', auth.allow('view'), async (req, res) => {
    const host = String(req.query.host || '');
    // Only sites found in our own DNS, so this can't be used to probe other machines.
    if (!overview.hasSite(host)) return res.status(404).json({ error: 'Unknown website' });
    const checks = await Promise.all([checkSsl(host), checkSsl(`www.${host}`)]);
    audit.record(req.user, 'servers.ssl_checked', checks.map((check) => `${check.host}: ${check.message}`).join('; '));
    return res.json({ checks });
  });
  app.get('/api/certificates/:domain', auth.allow('view'), async (req, res) => {
    if (!(await overview.hasDomain(req.params.domain))) return res.status(404).json({ error: 'Unknown main domain' });
    return res.json(await certificates.usage(req.params.domain));
  });
  app.get('/api/audit', auth.allow('view'), (req, res) => res.json(audit.list(req.query)));

  const rowsBody = express.json({ limit: '1mb' });
  app.get('/api/onboarding', auth.allow('view'), async (req, res) => res.json({ ...(await onboarding.overview()), steps: STEPS, offlineSteps: OFFLINE_STEPS }));
  app.post('/api/onboarding/check', auth.allow('clients.add'), rowsBody, async (req, res) => {
    const result = await onboarding.check(req.body);
    const wrong = result.rows.filter((row) => Object.keys(row.errors).length).length;
    audit.record(req.user, 'clients.checked', `${clients(result.rows.length)} checked, ${wrong ? `${wrong} need changes` : 'all ready'}`);
    res.json(result);
  });
  app.post('/api/onboarding/split', auth.allow('clients.add'), rowsBody, async (req, res) => {
    const result = await onboarding.split(req.body);
    const count = (key) => new Set(result.rows.map((row) => row[key]).filter(Boolean)).size;
    audit.record(req.user, 'clients.split', `${clients(result.rows.length)} split over ${count('mainDomain')} main domains and ${count('server')} servers`);
    res.json(result);
  });
  app.post('/api/onboarding/confirm', auth.allow('clients.add'), rowsBody, async (req, res) => {
    const result = await onboarding.confirm(req.body, req.user);
    audit.record(req.user, ...(result.saved
      ? ['clients.saved', `${clients(result.count)} saved: ${result.hosts.join(', ')}`]
      : ['clients.not_saved', `${clients(result.rows.length)} not saved, because the list needs changes`]));
    res.status(result.saved ? 201 : 409).json(result);
  });
  app.patch('/api/onboarding/details', auth.allow('clients.edit'), rowsBody, async (req, res) => {
    const { field, value, changed } = await onboarding.setDetail(req.body);
    if (changed.length) {
      const { label, action, show } = DETAILS[field];
      const text = (item) => (item === null || item === undefined ? 'none' : show(item));
      const before = [...new Set(changed.map((item) => text(item[field])))].join(', ');
      audit.record(req.user, action, `${label} changed from ${before} to ${text(value)}: ${changed.map((item) => item.host).join(', ')}`);
    }
    res.json({ changed: changed.length });
  });
  app.post('/api/onboarding/create', auth.allow('clients.create'), rowsBody, async (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
    const started = await creator.start(ids, req.user);
    if (!started) return res.status(404).json({ error: 'These clients are not on the saved list' });
    return res.status(202).json({ started: started.items.length, skipped: started.skipped });
  });
  app.post('/api/onboarding/stop', auth.allow('clients.create'), (req, res) => {
    if (!creator.stop(req.user)) return res.status(409).json({ error: 'No clients are being created' });
    return res.json({ ok: true });
  });
  app.post('/api/onboarding/offline', auth.allow('clients.remove'), rowsBody, async (req, res) => {
    const list = (value) => (Array.isArray(value) ? value.map(String) : []);
    // ids are saved clients, hosts are websites that were made before this app.
    const started = await offline.start(list(req.body?.ids), req.user, list(req.body?.hosts));
    if (!started) return res.status(404).json({ error: 'These websites were not found' });
    return res.status(202).json({ started: started.items.length, skipped: started.skipped });
  });
  app.delete('/api/onboarding/:id', auth.allow('clients.remove'), async (req, res) => {
    const removed = await onboarding.remove(req.params.id);
    if (!removed) return res.status(404).json({ error: 'Not found' });
    audit.record(req.user, 'clients.removed', `${removed.host} removed from the saved list`);
    return res.json({ ok: true });
  });

  app.get('/api/deployments', auth.allow('view'), (req, res) => res.json(deployments.list()));
  app.get('/api/deployments/versions/:repository', auth.allow('view'), async (req, res) => (
    res.json(await deployments.versions(req.params.repository, { fresh: req.query.fresh === '1' }))));
  app.get('/api/deployments/:id', auth.allow('view'), (req, res) => res.json(deployments.find(req.params.id)));
  app.get('/api/deployments/:id/log', auth.allow('view'), (req, res) => res.json(deployments.log(req.params.id, req.query.server, req.query.from)));
  app.post('/api/deployments', auth.allow('deployments.run'), express.json({ limit: '50kb' }), async (req, res) => (
    res.status(202).json((await deployments.start(req.body, req.user)).deployment)));
  app.post('/api/deployments/:id/stop', auth.allow('deployments.run'), async (req, res) => res.json(await deployments.stop(req.params.id, req.user)));

  const manageUsers = auth.allow('users.manage');
  app.get('/api/users', manageUsers, (req, res) => res.json({ users: users.list(), roles: users.roles() }));
  app.post('/api/users', manageUsers, smallBody, async (req, res) => res.status(201).json(await users.create(req.user, req.body)));
  app.patch('/api/users/:id', manageUsers, smallBody, (req, res) => res.json(users.update(req.user, req.params.id, req.body)));
  app.post('/api/users/:id/password', manageUsers, smallBody, async (req, res) => {
    await users.resetPassword(req.user, req.params.id, req.body?.password);
    res.json({ ok: true });
  });
  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

  if (existsSync(WEB_DIR)) app.use(express.static(WEB_DIR));

  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.expose && error.status && !error.type) return res.status(error.status).json({ error: error.message });
    const status = error.status >= 400 && error.status < 500 ? error.status : 500;
    if (status === 500) console.error(error);
    return res.status(status).json({ error: status === 500 ? 'Something went wrong on the server' : 'Bad request' });
  });
  return app;
}
