import 'dotenv/config';

const text = (name) => (process.env[name] || '').trim();

const sshPrivateKey = Buffer.from(text('SSH_PRIVATE_KEY_BASE64'), 'base64');

const billing = {
  host: text('BILLING_DB_HOST'),
  port: Number(text('BILLING_DB_PORT') || 3306),
  user: text('BILLING_DB_USER'),
  password: process.env.BILLING_DB_PASSWORD || '',
  database: text('BILLING_DB_NAME'),
  // MySQL 8 logins need this without TLS. Only safe on the same machine or through an SSH tunnel.
  allowPublicKeyRetrieval: text('BILLING_DB_LOCAL_OR_TUNNEL') === 'true' || Boolean(text('BILLING_SSH_HOST')),
  tunnel: text('BILLING_SSH_HOST') ? {
    host: text('BILLING_SSH_HOST'),
    username: text('BILLING_SSH_USER'),
    hostKey: text('BILLING_SSH_HOST_KEY'),
    privateKey: sshPrivateKey,
  } : null,
};

export const config = {
  host: text('HOST') || '127.0.0.1',
  port: Number(text('PORT') || 4000),
  cookieSecure: text('COOKIE_SECURE') === 'true',
  hostingerToken: text('HOSTINGER_API_TOKEN'),
  sshPrivateKey,
  dbFile: text('DB_FILE') || 'data/app.db',
  // Only read once, to move the saved clients of earlier versions into the database.
  dataFile: text('DATA_FILE') || 'data/onboarding.json',
  // null means "not connected": the dashboard says so instead of inventing a status.
  billingDb: billing.host && billing.user && billing.database ? billing : null,
};
