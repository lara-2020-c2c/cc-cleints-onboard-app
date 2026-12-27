// For when no admin can sign in: node server/reset-password.js <username>
import { randomBytes } from 'node:crypto';
import { createAudit } from './audit.js';
import { config } from './config.js';
import { openDatabase } from './db.js';
import { createUsers } from './users.js';

const db = openDatabase(config.dbFile);
const users = createUsers({ db, audit: createAudit(db) });
const user = users.byUsername(process.argv[2]);

if (!user) {
  console.error('Usage: node server/reset-password.js <username> (this username was not found)');
  process.exitCode = 1;
} else {
  const password = randomBytes(12).toString('base64url');
  await users.resetPassword(null, user.id, password);
  console.log(`Temporary password for ${user.username}: ${password}`);
  if (!user.active) console.log('This account is turned off. Another admin must turn it on.');
}
db.close();
