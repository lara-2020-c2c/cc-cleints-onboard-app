import { randomBytes } from 'node:crypto';
import { config } from './config.js';
import { createApp } from './app.js';
import { createAudit } from './audit.js';
import { createAuth } from './auth.js';
import { createBillingReader } from './billing.js';
import { openDatabase } from './db.js';
import { createCertificates } from './certificates.js';
import { createCreator } from './create.js';
import { createDeployments } from './deployments.js';
import { createHostingerClient } from './hostinger.js';
import { createOffline } from './offline.js';
import { createOnboarding } from './onboarding.js';
import { createOverview } from './overview.js';
import { createProbe } from './remote.js';
import { createStore, moveFileToTable } from './store.js';
import { repositories, targets } from './targets.js';
import { createUsers } from './users.js';

const db = openDatabase(config.dbFile);
const audit = createAudit(db);
const users = createUsers({ db, audit });
const setupCode = users.isEmpty() ? randomBytes(6).toString('hex') : null;

const hostinger = config.hostingerToken ? createHostingerClient({ token: config.hostingerToken }) : null;
const overview = createOverview({
  hostinger,
  readBilling: config.billingDb ? createBillingReader(config.billingDb) : null,
});
const auth = createAuth({ db, users, audit, secure: config.cookieSecure, setupCode });
const certificates = createCertificates({ db, overview });
const store = createStore(db);
const moved = moveFileToTable(config.dataFile, store);
if (moved) console.log(`Moved ${moved} saved clients from ${config.dataFile} into the database`);
const onboarding = createOnboarding({
  overview, certificates, store, probe: createProbe({ targets, privateKey: config.sshPrivateKey }),
});
await onboarding.recover();
const deployments = createDeployments({ db, overview, audit, targets, repositories, privateKey: config.sshPrivateKey, isServerBusy: onboarding.isBusyOn });
deployments.resume();
const creator = createCreator({ onboarding, overview, hostinger, audit, targets, certificates, privateKey: config.sshPrivateKey, isDeploying: deployments.isBusy });
const offline = createOffline({ onboarding, overview, hostinger, audit, targets, privateKey: config.sshPrivateKey, isDeploying: deployments.isBusy });

const server = createApp({ auth, users, audit, overview, onboarding, creator, offline, certificates, deployments }).listen(config.port, config.host, (error) => {
  if (error) throw error;
  console.log(`Listening on http://${config.host}:${config.port}`);
  console.log(`Hostinger: ${config.hostingerToken ? 'token set' : 'not connected'}; billing: ${config.billingDb ? 'configured' : 'not connected'}`);
  if (setupCode) console.log(`No users yet. Open the app and create the first admin with this setup code: ${setupCode}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
